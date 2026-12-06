# Regression coverage for safe dataset parsing and runner result serialization.
from __future__ import annotations

import datetime as dt
import math
import tempfile
import unittest
from pathlib import Path

from analysis_cli import json_safe, open_dataset, unique_column_names, validate_select


class AnalysisCliTests(unittest.TestCase):
    def test_accepts_single_dataset_select_and_quoted_keyword(self):
        self.assertEqual(
            validate_select("SELECT 'DELETE' AS note FROM data"),
            "SELECT 'DELETE' AS note FROM data",
        )

    def test_rejects_extra_table_sources_even_with_aliases(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT d.* FROM data AS d, range(5) AS r")
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM data, (VALUES (1)) AS extra(value)")

    def test_rejects_table_function_sources(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM read_csv_auto('other.csv')")

    def test_rejects_subqueries_and_multiple_statements(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM data WHERE x IN (SELECT x FROM data)")
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM data; SELECT 2")

    def test_json_safe_handles_nonfinite_and_large_integers(self):
        result = json_safe({"nan": float("nan"), "inf": float("inf"), "id": 9007199254740993})
        self.assertIsNone(result["nan"])
        self.assertIsNone(result["inf"])
        self.assertEqual(result["id"], "9007199254740993")

    def test_duplicate_result_columns_get_unique_names(self):
        self.assertEqual(unique_column_names(["value", "value", "Value"]), ["value", "value_2", "Value_3"])

    def test_tsv_uses_a_real_tab_delimiter(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sample.tsv"
            path.write_text("name\tamount\nalpha\t12\nbeta\t20\n", encoding="utf-8")
            conn, _ = open_dataset(str(path))
            try:
                rows = conn.execute("SELECT name, amount FROM data ORDER BY name").fetchall()
                self.assertEqual(rows, [("alpha", 12), ("beta", 20)])
            finally:
                conn.close()

    def test_excel_preserves_numeric_and_date_types(self):
        import openpyxl

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sample.xlsx"
            workbook = openpyxl.Workbook()
            sheet = workbook.active
            sheet.append(["amount", "day"])
            sheet.append([12, dt.date(2026, 12, 6)])
            sheet.append([20, dt.date(2026, 12, 7)])
            workbook.save(path)
            conn, _ = open_dataset(str(path))
            try:
                schema = {row[0]: row[1] for row in conn.execute("DESCRIBE data").fetchall()}
                self.assertIn("INT", schema["amount"].upper())
                self.assertIn("TIMESTAMP", schema["day"].upper())
                self.assertEqual(conn.execute("SELECT SUM(amount) FROM data").fetchone()[0], 32)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
