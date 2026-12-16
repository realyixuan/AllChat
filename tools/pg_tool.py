#!/usr/bin/env python3
"""PostgreSQL demo tool participant.

Reads the command from ``ALLCHAT_COMMAND`` and runs it against the dedicated
``allchat_demo`` database through ``psql``. Shortcuts: ``help``, ``tables``,
``describe <table>`` and SQL queries (defaulting to SELECT; INSERT/UPDATE/DELETE
are allowed for the demo database, destructive DDL/admin commands are blocked).
"""

from __future__ import annotations

import csv
import io
import os
import re
import shutil
import subprocess
import sys

HOST = os.environ.get("PGHOST") or "127.0.0.1"
PORT = os.environ.get("PGPORT") or "5432"
DATABASE = os.environ.get("PGDATABASE") or "allchat_demo"
USER = os.environ.get("PGUSER") or "allchat"
PASSWORD = os.environ.get("PGPASSWORD") or "allchat"

MAX_DISPLAY_ROWS = 100

HELP = f"""### PostgreSQL tool
Usage: `@pg <command>` — runs against `{DATABASE}` on `{HOST}:{PORT}`.

| Command | Example |
|---|---|
| List tables | `@pg tables` |
| Describe a table | `@pg describe deployments` |
| SQL query | `@pg SELECT name, status FROM projects ORDER BY name` |
| SQL with spaces | `@pg sql SELECT * FROM incidents WHERE status = 'open'` |
| Demo writes | `@pg UPDATE projects SET status = 'paused' WHERE name = 'Mobile App'` |

Demo tables: `projects`, `deployments`, `team_members`, `incidents`.
Destructive/admin commands (`DROP`, `TRUNCATE`, `ALTER`, `GRANT`, ...) are blocked."""

SEED_SQL = """
CREATE TABLE IF NOT EXISTS projects (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deployments (
  id SERIAL PRIMARY KEY,
  project TEXT NOT NULL REFERENCES projects(name) ON UPDATE CASCADE,
  environment TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL,
  deployed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project, environment, version)
);

CREATE TABLE IF NOT EXISTS team_members (
  id SERIAL PRIMARY KEY,
  handle TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  on_call BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS incidents (
  id SERIAL PRIMARY KEY,
  title TEXT UNIQUE NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO projects (name, owner, status, created_at) VALUES
  ('AllChat', 'iris', 'active', NOW() - INTERVAL '30 days'),
  ('Search API', 'bob', 'active', NOW() - INTERVAL '21 days'),
  ('Billing Portal', 'alice', 'beta', NOW() - INTERVAL '14 days'),
  ('Mobile App', 'carol', 'paused', NOW() - INTERVAL '7 days')
ON CONFLICT (name) DO NOTHING;

INSERT INTO deployments (project, environment, version, status, deployed_at) VALUES
  ('AllChat', 'production', 'v2.4.0', 'deployed', NOW() - INTERVAL '2 days'),
  ('AllChat', 'staging', 'v2.4.1', 'deployed', NOW() - INTERVAL '3 hours'),
  ('AllChat', 'production', 'v2.4.1', 'pending', NOW() - INTERVAL '20 minutes'),
  ('Search API', 'production', 'v1.8.2', 'deployed', NOW() - INTERVAL '5 days'),
  ('Search API', 'staging', 'v1.9.0', 'building', NOW() - INTERVAL '12 minutes'),
  ('Billing Portal', 'staging', 'v3.1.0', 'failed', NOW() - INTERVAL '1 hour'),
  ('Mobile App', 'staging', 'v0.9.4', 'deployed', NOW() - INTERVAL '4 days')
ON CONFLICT (project, environment, version) DO NOTHING;

INSERT INTO team_members (handle, name, role, on_call) VALUES
  ('alice', 'Alice Chen', 'Frontend Engineer', FALSE),
  ('bob', 'Bob Li', 'Backend Engineer', TRUE),
  ('carol', 'Carol Wu', 'QA Engineer', FALSE),
  ('dave', 'Dave Park', 'Team Lead', FALSE),
  ('iris', 'Iris Zhou', 'IT Operations', TRUE)
ON CONFLICT (handle) DO NOTHING;

INSERT INTO incidents (title, severity, status, assignee, created_at) VALUES
  ('Search latency regression', 'high', 'investigating', 'bob', NOW() - INTERVAL '3 hours'),
  ('Staging deploy rollback', 'medium', 'resolved', 'iris', NOW() - INTERVAL '1 day'),
  ('Billing webhook retries', 'medium', 'open', 'alice', NOW() - INTERVAL '5 hours'),
  ('Mobile login timeout', 'low', 'monitoring', 'carol', NOW() - INTERVAL '2 days')
ON CONFLICT (title) DO NOTHING;
"""

FORBIDDEN_RE = re.compile(
    r"\b(drop|truncate|alter|create|grant|revoke|copy|do|call|execute|reset|"
    r"listen|notify|prepare|deallocate|discard|vacuum|analyze|reindex|cluster|"
    r"lock|merge|begin|commit|rollback|savepoint|release)\b",
    re.IGNORECASE,
)
ALLOWED_START_RE = re.compile(
    r"^(select|with|show|explain|table|insert|update|delete)\b", re.IGNORECASE
)
WRITE_RE = re.compile(r"\b(insert|update|delete)\b", re.IGNORECASE)


def pg_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PGHOST"] = env.get("PGHOST") or HOST
    env["PGPORT"] = env.get("PGPORT") or PORT
    env["PGDATABASE"] = env.get("PGDATABASE") or DATABASE
    env["PGUSER"] = env.get("PGUSER") or USER
    env["PGPASSWORD"] = env.get("PGPASSWORD") or PASSWORD
    env.setdefault("PGCONNECT_TIMEOUT", "5")
    return env


def run_psql(sql: str, *, csv_mode: bool = False, timeout: float = 8.0) -> tuple[str, str, int]:
    binary = shutil.which("psql")
    if not binary:
        return "", "psql not found in PATH.", 127
    args = [binary, "-X", "-v", "ON_ERROR_STOP=1", "-P", "pager=off"]
    if csv_mode:
        args.append("--csv")
    args.extend(["-c", sql])
    try:
        completed = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=pg_env(),
        )
        return completed.stdout, completed.stderr, completed.returncode
    except subprocess.TimeoutExpired:
        return "", f"psql timed out after {timeout}s.", 124


SEED_CHECK_SQL = (
    "SELECT count(*) = 4 AS seeded FROM information_schema.tables "
    "WHERE table_schema = 'public' AND table_name IN "
    "('projects', 'deployments', 'team_members', 'incidents')"
)


def ensure_seed() -> None:
    stdout, stderr, code = run_psql(SEED_CHECK_SQL, csv_mode=True)
    if code != 0:
        raise RuntimeError(
            f"PostgreSQL is not reachable at {DATABASE} on {HOST}:{PORT}: "
            f"{stderr.strip() or f'psql exited {code}'}"
        )
    rows = [row for row in csv.reader(io.StringIO(stdout)) if row]
    if len(rows) > 1 and rows[1] and rows[1][0].strip().lower() in ("t", "true"):
        # Tables already exist: do not re-run INSERT ... ON CONFLICT DO NOTHING,
        # because even conflicting inserts advance serial sequences and create
        # gaps in user-visible IDs.
        return
    _, stderr, code = run_psql(SEED_SQL, timeout=12.0)
    if code != 0:
        raise RuntimeError(
            f"PostgreSQL is not reachable or demo tables could not be prepared "
            f"({DATABASE} on {HOST}:{PORT}): {stderr.strip() or f'psql exited {code}'}"
        )


def escape_cell(value: str) -> str:
    return str(value).replace("|", "\\|").replace("\r", " ").replace("\n", " ")


def format_markdown_table(csv_text: str, *, max_rows: int = MAX_DISPLAY_ROWS) -> str:
    rows = [row for row in csv.reader(io.StringIO(csv_text)) if row]
    if not rows:
        return "(no rows)"
    header = rows[0]
    body = rows[1:]
    lines = [
        "| " + " | ".join(escape_cell(cell) for cell in header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    for row in body[:max_rows]:
        padded = list(row[: len(header)]) + [""] * max(0, len(header) - len(row))
        lines.append("| " + " | ".join(escape_cell(cell) for cell in padded) + " |")
    if len(body) > max_rows:
        lines.append("")
        lines.append(f"_showing {max_rows} of {len(body)} rows_")
    return "\n".join(lines)


def validate_sql(raw: str) -> tuple[str | None, str | None]:
    sql = raw.strip()
    if sql.endswith(";"):
        sql = sql[:-1].rstrip()
    if not sql:
        return None, "Empty SQL query."
    if ";" in sql:
        return None, "Only one SQL statement is allowed at a time."
    if sql.lstrip().startswith("\\"):
        return None, "psql meta-commands are not allowed here; try `@pg tables` or `@pg describe <table>`."
    if not ALLOWED_START_RE.match(sql):
        return None, (
            "Only SELECT/WITH/SHOW/EXPLAIN/TABLE queries and INSERT/UPDATE/DELETE "
            "are allowed. Try `@pg help`."
        )
    if FORBIDDEN_RE.search(sql):
        return None, "Destructive/admin SQL commands are blocked by the AllChat pg tool."
    return sql, None


def query_tables() -> int:
    sql = """
SELECT 'projects' AS table_name, count(*) AS rows FROM projects
UNION ALL SELECT 'deployments', count(*) FROM deployments
UNION ALL SELECT 'team_members', count(*) FROM team_members
UNION ALL SELECT 'incidents', count(*) FROM incidents
ORDER BY table_name
""".strip()
    stdout, stderr, code = run_psql(sql, csv_mode=True)
    if code != 0:
        print(stderr.strip() or f"psql exited with {code}", file=sys.stderr)
        return code
    print("### Tables\n")
    print(format_markdown_table(stdout))
    print("\nTry `@pg describe <table>` or a SQL query like `@pg SELECT * FROM projects`.")
    return 0


def describe_table(table: str) -> int:
    name = table.strip().lower()
    if not re.fullmatch(r"[a-z_][a-z0-9_]*", name):
        print("Usage: @pg describe <table>", file=sys.stderr)
        return 2
    sql = f"""
SELECT column_name, data_type,
       CASE WHEN is_nullable = 'YES' THEN 'yes' ELSE 'no' END AS nullable,
       COALESCE(column_default, '') AS default_value
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = '{name}'
ORDER BY ordinal_position
""".strip()
    stdout, stderr, code = run_psql(sql, csv_mode=True)
    if code != 0:
        print(stderr.strip() or f"psql exited with {code}", file=sys.stderr)
        return code
    rows = [row for row in csv.reader(io.StringIO(stdout)) if row]
    if len(rows) <= 1:
        print(f'Unknown table "{name}". Try `@pg tables`.', file=sys.stderr)
        return 2
    print(f"### Table `{name}`\n")
    print(format_markdown_table(stdout))
    return 0


def run_query(sql: str) -> int:
    write_mode = bool(WRITE_RE.search(sql))
    stdout, stderr, code = run_psql(sql, csv_mode=not write_mode)
    if code != 0:
        print(stderr.strip() or f"psql exited with {code}", file=sys.stderr)
        return code
    if write_mode:
        trimmed = stdout.strip()
        print(trimmed or "OK")
    else:
        print(format_markdown_table(stdout))
    return 0


def main() -> int:
    raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
    if not raw or raw.lower() in ("help", "help?"):
        print(HELP)
        return 0

    try:
        ensure_seed()
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 1

    lowered = raw.lower()
    if lowered in ("tables", "\\dt"):
        return query_tables()

    if raw.startswith("\\d "):
        return describe_table(raw[3:])
    match = re.match(r"^(?:describe|desc|schema)\s+(.+)$", raw, re.IGNORECASE)
    if match:
        return describe_table(match.group(1))

    if lowered.startswith("sql "):
        raw = raw[4:].strip()

    sql, error = validate_sql(raw)
    if error:
        print(error, file=sys.stderr)
        return 2
    return run_query(sql)


if __name__ == "__main__":
    raise SystemExit(main())
