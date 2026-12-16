"""Pure unit tests for the PostgreSQL demo tool script."""

from __future__ import annotations

import importlib.util
import pathlib
import unittest

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent


def load_pg_tool():
    path = PROJECT_ROOT / "tools" / "pg_tool.py"
    spec = importlib.util.spec_from_file_location("pg_tool", path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class PgToolSqlTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pg = load_pg_tool()

    def test_allows_select_and_demo_writes(self):
        sql, error = self.pg.validate_sql("SELECT name FROM projects ORDER BY name;")
        self.assertIsNone(error)
        self.assertEqual(sql, "SELECT name FROM projects ORDER BY name")
        sql, error = self.pg.validate_sql("UPDATE projects SET status = 'paused' WHERE name = 'Mobile App'")
        self.assertIsNone(error)
        self.assertTrue(sql.startswith("UPDATE"))

    def test_blocks_ddl_and_multiple_statements(self):
        for query in (
            "DROP TABLE projects",
            "TRUNCATE incidents",
            "ALTER TABLE projects ADD COLUMN x int",
            "DELETE FROM projects; DROP TABLE projects",
            "\\dt",
            "SET search_path TO public",
        ):
            sql, error = self.pg.validate_sql(query)
            self.assertIsNone(sql, query)
            self.assertTrue(error, query)

    def test_formats_markdown_table_and_escapes_pipes(self):
        csv_text = 'name,status\n"All|Chat",active\nMobile,paused\n'
        markdown = self.pg.format_markdown_table(csv_text)
        self.assertIn("| name | status |", markdown)
        self.assertIn("| All\\|Chat | active |", markdown)
        self.assertIn("| Mobile | paused |", markdown)

    def test_ensure_seed_skips_existing_tables(self):
        from unittest import mock

        calls = []

        def fake_psql(sql, *, csv_mode=False, timeout=8.0):
            calls.append((sql, csv_mode))
            return "seeded\nt\n", "", 0

        with mock.patch.object(self.pg, "run_psql", side_effect=fake_psql):
            self.pg.ensure_seed()
        self.assertEqual(len(calls), 1)
        self.assertIn("information_schema.tables", calls[0][0])
        self.assertTrue(calls[0][1])

    def test_ensure_seed_runs_seed_only_when_missing(self):
        from unittest import mock

        calls = []
        responses = [("seeded\nf\n", "", 0), ("", "", 0)]

        def fake_psql(sql, *, csv_mode=False, timeout=8.0):
            calls.append((sql, csv_mode))
            return responses[len(calls) - 1]

        with mock.patch.object(self.pg, "run_psql", side_effect=fake_psql):
            self.pg.ensure_seed()
        self.assertEqual(len(calls), 2)
        self.assertIn("CREATE TABLE IF NOT EXISTS projects", calls[1][0])

    def test_caps_display_rows(self):
        csv_text = "id\n" + "\n".join(str(i) for i in range(1, 15))
        markdown = self.pg.format_markdown_table(csv_text, max_rows=5)
        self.assertIn("_showing 5 of 14 rows_", markdown)
        self.assertNotIn("| 6 |", markdown)


if __name__ == "__main__":
    unittest.main()
