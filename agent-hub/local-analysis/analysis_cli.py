from __future__ import annotations

import argparse
import json
import math
import re
from pathlib import Path
from typing import Any

import sqlglot
from sqlglot import exp

SUPPORTED = {".csv", ".tsv", ".txt", ".parquet", ".json", ".jsonl", ".ndjson", ".xlsx", ".xlsm"}
BLOCKED_FUNCTIONS = {
    "attach", "detach", "install", "load", "copy", "read_csv", "read_csv_auto",
    "read_parquet", "read_json", "read_json_auto", "read_ndjson", "parquet_scan",
    "csv_scan", "glob", "httpfs", "sqlite_scan", "postgres_scan", "mysql_scan",
    "query_table", "query_relation", "getenv",
}


def json_safe(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 9007199254740991:
        return str(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def emit(value: Any) -> None:
    print(json.dumps(json_safe(value), default=str, ensure_ascii=False, allow_nan=False))


def unique_column_names(names: list[str]) -> list[str]:
    result: list[str] = []
    used: set[str] = set()
    for index, raw in enumerate(names):
        base = str(raw) if raw is not None else f"column_{index + 1}"
        candidate = base
        suffix = 2
        while candidate.casefold() in used:
            candidate = f"{base}_{suffix}"
            suffix += 1
        used.add(candidate.casefold())
        result.append(candidate)
    return result


def sql_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def sql_identifier(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def open_dataset(path: str, sheet: str | None = None, memory_limit: str = "1GB"):
    try:
        import duckdb
    except ImportError as exc:
        raise RuntimeError("DuckDB is missing. Run: python -m pip install duckdb") from exc

    source = Path(path).expanduser().resolve(strict=True)
    if not source.is_file():
        raise ValueError(f"Not a file: {source}")
    ext = source.suffix.lower()
    if ext not in SUPPORTED:
        raise ValueError(f"Unsupported file type {ext!r}. Supported: {', '.join(sorted(SUPPORTED))}")

    temp_dir = Path.home() / ".local-analysis" / "tmp"
    temp_dir.mkdir(parents=True, exist_ok=True)
    conn = duckdb.connect(database=":memory:")
    conn.execute("SET threads = 2")
    conn.execute(f"SET memory_limit = {sql_string(memory_limit)}")
    conn.execute("SET preserve_insertion_order = false")
    conn.execute(f"SET temp_directory = {sql_string(str(temp_dir))}")
    conn.execute(f"SET allowed_paths = [{sql_string(str(source))}]")
    conn.execute(f"SET allowed_directories = [{sql_string(str(temp_dir))}]")

    p = sql_string(str(source))
    if ext in {".csv", ".tsv", ".txt"}:
        delim = "\\t" if ext == ".tsv" else ("," if ext == ".csv" else None)
        if delim is None:
            conn.execute(f"CREATE VIEW data AS SELECT * FROM read_csv_auto({p})")
        else:
            conn.execute(f"CREATE VIEW data AS SELECT * FROM read_csv_auto({p}, delim={sql_string(delim)}, sample_size=-1)")
    elif ext == ".parquet":
        conn.execute(f"CREATE VIEW data AS SELECT * FROM read_parquet({p})")
    elif ext in {".json", ".jsonl", ".ndjson"}:
        conn.execute(f"CREATE VIEW data AS SELECT * FROM read_json_auto({p}, sample_size=-1)")
    else:
        try:
            import openpyxl
        except ImportError as exc:
            conn.close()
            raise RuntimeError("Excel support is missing. Run: python -m pip install openpyxl") from exc
        workbook = openpyxl.load_workbook(source, read_only=True, data_only=True)
        selected = sheet or workbook.sheetnames[0]
        if selected not in workbook.sheetnames:
            available = workbook.sheetnames
            workbook.close()
            conn.close()
            raise ValueError(f"Worksheet {selected!r} not found. Available: {available}")
        iterator = workbook[selected].iter_rows(values_only=True)
        headers = next(iterator, None)
        if not headers:
            workbook.close()
            conn.close()
            raise ValueError("Worksheet is empty.")
        names: list[str] = []
        for i, name in enumerate(headers):
            base = str(name).strip() if name is not None else f"column_{i+1}"
            base = re.sub(r"[^A-Za-z0-9_]", "_", base) or f"column_{i+1}"
            if not base[0].isalpha() and base[0] != "_":
                base = "_" + base
            candidate, n = base, 2
            while candidate.lower() in {x.lower() for x in names}:
                candidate, n = f"{base}_{n}", n + 1
            names.append(candidate)
        cols = ", ".join(f"{sql_identifier(n)} VARCHAR" for n in names)
        conn.execute(f"CREATE TABLE data ({cols})")
        placeholders = ", ".join("?" for _ in names)
        batch = []
        for row in iterator:
            values = list(row[:len(names)])
            values += [None] * (len(names) - len(values))
            batch.append(tuple(None if v is None else str(v) for v in values))
            if len(batch) >= 1000:
                conn.executemany(f"INSERT INTO data VALUES ({placeholders})", batch)
                batch.clear()
        if batch:
            conn.executemany(f"INSERT INTO data VALUES ({placeholders})", batch)
        workbook.close()

    # Queries can access only the selected source file and this private spill directory.
    conn.execute("SET enable_external_access = false")
    conn.execute("SET lock_configuration = true")
    return conn, source


def inspect_dataset(conn, source: Path, sample_rows: int = 10) -> dict[str, Any]:
    schema = conn.execute("DESCRIBE SELECT * FROM data").fetchall()
    row_count = conn.execute("SELECT COUNT(*) FROM data").fetchone()[0]
    columns = []
    for name, dtype, *_ in schema:
        ident = sql_identifier(name)
        nulls, distinct = conn.execute(
            f"SELECT COUNT(*) FILTER (WHERE {ident} IS NULL), approx_count_distinct({ident}) FROM data"
        ).fetchone()
        item = {"name": name, "type": dtype, "null_count": nulls, "approx_distinct": distinct}
        if any(t in dtype.upper() for t in ("INT", "DECIMAL", "DOUBLE", "FLOAT", "REAL", "HUGEINT")):
            lo, hi, avg = conn.execute(
                f"SELECT MIN({ident}), MAX({ident}), AVG(TRY_CAST({ident} AS DOUBLE)) FROM data"
            ).fetchone()
            item.update({"min": lo, "max": hi, "average": avg})
        columns.append(item)
    sample_result = conn.execute(f"SELECT * FROM data LIMIT {max(0, min(sample_rows, 100))}")
    names = unique_column_names([d[0] for d in sample_result.description])
    sample = [dict(zip(names, row)) for row in sample_result.fetchall()]
    return {
        "ok": True, "file": str(source), "format": source.suffix.lower(),
        "row_count": row_count, "column_count": len(columns), "columns": columns, "sample": sample,
    }


def validate_select(sql: str) -> str:
    query = sql.strip()
    if not query:
        raise ValueError("Provide exactly one SELECT statement.")
    try:
        statements = sqlglot.parse(query, read="duckdb")
    except sqlglot.errors.ParseError as exc:
        raise ValueError("The SQL query could not be parsed.") from exc
    if len(statements) != 1 or statements[0] is None:
        raise ValueError("Provide exactly one SELECT statement; multiple statements are not allowed.")
    tree = statements[0]
    if not isinstance(tree, exp.Select):
        raise ValueError("Only a single SELECT query is allowed.")
    if len(list(tree.find_all(exp.Select))) != 1 or tree.find(exp.Subquery) or tree.args.get("with_"):
        raise ValueError("Subqueries and common table expressions are disabled.")
    if tree.find(exp.Join):
        raise ValueError("Joins are disabled.")
    tables = list(tree.find_all(exp.Table))
    if len(tables) != 1:
        raise ValueError("Queries must read only the supplied dataset table.")
    table = tables[0]
    if table.name.casefold() != "data" or table.db or table.catalog:
        raise ValueError("Queries must read only FROM data.")
    for function in tree.find_all(exp.Func):
        names = {str(function.sql_name()).casefold(), str(function.name).casefold(), str(function.key).casefold()}
        if names & BLOCKED_FUNCTIONS or any(name.startswith(("read_", "write_", "duckdb_")) for name in names):
            raise ValueError("The query contains a blocked command or external file function.")
    return query


def run_query(conn, sql: str, limit: int = 1000) -> dict[str, Any]:
    query = validate_select(sql)
    cap = max(1, min(int(limit), 5000))
    result = conn.execute(f"SELECT * FROM ({query}) AS analysis_result LIMIT {cap}")
    names = unique_column_names([d[0] for d in result.description])
    rows = result.fetchall()
    return {"ok": True, "columns": names, "rows": [dict(zip(names, row)) for row in rows],
            "returned": len(rows), "limit": cap}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local, quota-free data analysis using DuckDB.")
    parser.add_argument("--memory-limit", default="1GB", help="DuckDB memory cap, e.g. 512MB or 2GB")
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("inspect", "sample"):
        p = sub.add_parser(command)
        p.add_argument("file")
        p.add_argument("--rows", type=int, default=10)
        p.add_argument("--sheet", default=None, help="Excel worksheet name")
    q = sub.add_parser("query")
    q.add_argument("file")
    q.add_argument("--sql", required=True)
    q.add_argument("--limit", type=int, default=1000)
    q.add_argument("--sheet", default=None)
    args = parser.parse_args(argv)
    conn = None
    try:
        conn, source = open_dataset(args.file, getattr(args, "sheet", None), args.memory_limit)
        if args.command == "inspect":
            emit(inspect_dataset(conn, source, args.rows))
        elif args.command == "sample":
            result = conn.execute(f"SELECT * FROM data LIMIT {max(1, min(args.rows, 5000))}")
            names = unique_column_names([d[0] for d in result.description])
            emit({"ok": True, "file": str(source), "rows": [dict(zip(names, row)) for row in result.fetchall()]})
        else:
            emit(run_query(conn, args.sql, args.limit))
        return 0
    except Exception as exc:
        emit({"ok": False, "error": str(exc), "type": type(exc).__name__})
        return 1
    finally:
        if conn is not None:
            conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
