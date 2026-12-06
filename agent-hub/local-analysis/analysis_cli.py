from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

SUPPORTED = {".csv", ".tsv", ".txt", ".parquet", ".json", ".jsonl", ".ndjson", ".xlsx", ".xlsm"}
BLOCKED_SQL = re.compile(
    r"\b(attach|detach|install|load|copy|export|import|create|drop|alter|insert|update|delete|truncate|"
    r"call|pragma|set|reset|vacuum|checkpoint|begin|commit|rollback|read_[a-z0-9_]+|write_[a-z0-9_]+|"
    r"glob|httpfs|sqlite_scan|postgres_scan|mysql_scan|query_table|query_relation|duckdb_[a-z0-9_]+|getenv)\b",
    re.IGNORECASE,
)


def emit(value: Any) -> None:
    print(json.dumps(value, default=str, ensure_ascii=False))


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
    names = [d[0] for d in sample_result.description]
    sample = [dict(zip(names, row)) for row in sample_result.fetchall()]
    return {
        "ok": True, "file": str(source), "format": source.suffix.lower(),
        "row_count": row_count, "column_count": len(columns), "columns": columns, "sample": sample,
    }


def validate_select(sql: str) -> str:
    query = sql.strip()
    if query.endswith(";"):
        query = query[:-1].rstrip()
    if not query or ";" in query:
        raise ValueError("Provide exactly one SELECT statement; multiple statements are not allowed.")
    if not re.match(r"^SELECT\b", query, re.IGNORECASE):
        raise ValueError("Only a single SELECT query is allowed.")
    if BLOCKED_SQL.search(query):
        raise ValueError("The query contains a blocked command or external file function.")
    if re.search(r"--|/\*|\b(JOIN|UNION|INTERSECT|EXCEPT|UNNEST)\b|\bFROM\s*\(|\(\s*SELECT\b", query, re.IGNORECASE):
        raise ValueError("Joins, set operations, and nested FROM sources are disabled.")
    if re.search(r"\bFROM\s+data\s*,", query, re.IGNORECASE):
        raise ValueError("Additional FROM sources are disabled.")
    if not re.search(r"\bFROM\s+data\b", query, re.IGNORECASE):
        raise ValueError("Queries must read from the supplied dataset using FROM data.")
    return query


def run_query(conn, sql: str, limit: int = 1000) -> dict[str, Any]:
    query = validate_select(sql)
    cap = max(1, min(int(limit), 5000))
    result = conn.execute(f"SELECT * FROM ({query}) AS analysis_result LIMIT {cap}")
    names = [d[0] for d in result.description]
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
            names = [d[0] for d in result.description]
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
