import csv
import tempfile
import unittest
from pathlib import Path

from analysis_cli import inspect_dataset, open_dataset, run_query, validate_select


class SafeQueryTests(unittest.TestCase):
    def test_accepts_select_from_data(self):
        sql = "SELECT category, COUNT(*) AS n FROM data GROUP BY category"
        self.assertEqual(validate_select(sql), sql)

    def test_rejects_mutation(self):
        with self.assertRaises(ValueError):
            validate_select("DELETE FROM data")

    def test_rejects_external_file_functions(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT read_text('/private/file') FROM data")

    def test_rejects_multiple_statements(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM data; DROP TABLE data")

    def test_rejects_join_extra_source_and_subquery(self):
        for sql in (
            "SELECT * FROM data JOIN range(5) r ON true",
            "SELECT * FROM data, range(5)",
            "SELECT * FROM data WHERE x IN (SELECT * FROM range(5))",
        ):
            with self.subTest(sql=sql), self.assertRaises(ValueError):
                validate_select(sql)

    def test_rejects_sql_comments(self):
        with self.assertRaises(ValueError):
            validate_select("SELECT * FROM data -- comment")


class DuckDBIntegrationTests(unittest.TestCase):
    def test_csv_profile_and_query(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "sample.csv"
            with source.open("w", newline="", encoding="utf-8") as handle:
                writer = csv.writer(handle)
                writer.writerow(["category", "amount"])
                writer.writerow(["A", 10])
                writer.writerow(["A", 20])
                writer.writerow(["B", 5])

            conn, resolved = open_dataset(str(source), memory_limit="256MB")
            try:
                profile = inspect_dataset(conn, resolved, sample_rows=2)
                self.assertEqual(profile["row_count"], 3)
                self.assertEqual(profile["column_count"], 2)
                result = run_query(
                    conn,
                    "SELECT category, SUM(amount) AS total FROM data GROUP BY category ORDER BY category",
                )
                self.assertEqual(result["returned"], 2)
                self.assertEqual(result["rows"][0]["total"], 30)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
