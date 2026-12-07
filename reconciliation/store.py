"""Persist immutable reconciliation runs and transactional review decisions."""

import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

SCHEMA = (
    """CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, kind TEXT NOT NULL, sources TEXT NOT NULL,
        counts TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS invoices (
        run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, display_order INTEGER NOT NULL,
        result TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(run_id, id)
    )""",
    """CREATE TABLE IF NOT EXISTS audit (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), invoice_id TEXT,
        created_at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, note TEXT NOT NULL,
        FOREIGN KEY(run_id, invoice_id) REFERENCES invoices(run_id, id)
    )""",
    """CREATE INDEX IF NOT EXISTS audit_run_date ON audit(run_id, created_at)""",
)


def timestamp():
    return datetime.now(timezone.utc).isoformat()


class ReviewConflict(ValueError):
    pass


class Store:
    def __init__(self, path=None, database_url=None):
        self.path = Path(path or os.environ.get("INVOICE_DB_PATH", "data/reconciliation.sqlite3"))
        self.database_url = database_url or os.environ.get("DATABASE_URL")

    @contextmanager
    def connect(self):
        if self.database_url:
            import psycopg
            from psycopg.rows import dict_row

            connection = psycopg.connect(self.database_url, row_factory=dict_row)
        else:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            connection = sqlite3.connect(self.path, timeout=10)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def execute(self, connection, sql, parameters=()):
        return connection.execute(sql.replace("?", "%s") if self.database_url else sql, parameters)

    def initialize(self):
        with self.connect() as connection:
            for statement in SCHEMA:
                self.execute(connection, statement)

    def create_run(self, run_id, kind, sources, counts, invoices):
        now = timestamp()
        with self.connect() as connection:
            insertion = self.execute(connection, """INSERT INTO runs (id, created_at, kind, sources, counts)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING""",
                (run_id, now, kind, json.dumps(sources), json.dumps(counts)))
            if insertion.rowcount == 0:
                return False
            for order, invoice in enumerate(invoices):
                status = "needs_review" if invoice["issues"] else "matched"
                self.execute(connection, """INSERT INTO invoices (run_id, id, display_order, result, status)
                    VALUES (?, ?, ?, ?, ?)""", (run_id, invoice["id"], order, json.dumps(invoice), status))
            self.add_event(connection, run_id, None, "System", "reconciled",
                           f"Compared {len(invoices)} invoices across the three source files.", now)
        return True

    def list_runs(self):
        with self.connect() as connection:
            rows = self.execute(connection, "SELECT * FROM runs ORDER BY created_at DESC, id DESC").fetchall()
            return [self.run_summary(row) for row in rows]

    @staticmethod
    def run_summary(row):
        return {
            "id": row["id"], "created_at": row["created_at"], "kind": row["kind"],
            "sources": json.loads(row["sources"]), "counts": json.loads(row["counts"]),
        }

    def get_run(self, run_id):
        with self.connect() as connection:
            run = self.execute(connection, "SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
            if run is None:
                return None
            # Load statuses and their corresponding audit trail in the same statement.
            rows = self.execute(connection, """SELECT i.result, i.status, i.display_order,
                a.id AS event_id, a.created_at, a.actor, a.action, a.note
                FROM invoices i LEFT JOIN audit a ON a.run_id = i.run_id AND a.invoice_id = i.id
                WHERE i.run_id = ? ORDER BY i.display_order, a.created_at, a.id""", (run_id,)).fetchall()
            invoices = {}
            events = []
            for row in rows:
                if row["display_order"] not in invoices:
                    invoices[row["display_order"]] = {**json.loads(row["result"]), "status": row["status"]}
                if row["event_id"]:
                    invoice = invoices[row["display_order"]]
                    events.append({
                        "id": row["event_id"], "invoice_id": invoice["id"], "invoice_number": invoice["number"],
                        "created_at": row["created_at"], "actor": row["actor"],
                        "action": row["action"], "note": row["note"],
                    })
            imports = self.execute(connection, """SELECT id, invoice_id, created_at, actor, action, note
                FROM audit WHERE run_id = ? AND invoice_id IS NULL""", (run_id,)).fetchall()
            events.extend(dict(row) for row in imports)
            events.sort(key=lambda event: (event["created_at"], event["id"]), reverse=True)
            return {**self.run_summary(run), "invoices": list(invoices.values()), "events": events}

    def add_event(self, connection, run_id, invoice_id, actor, action, note, now):
        self.execute(connection, """INSERT INTO audit (id, run_id, invoice_id, created_at, actor, action, note)
            VALUES (?, ?, ?, ?, ?, ?, ?)""", (uuid4().hex, run_id, invoice_id, now, actor, action, note))

    def review(self, run_id, invoice_id, status, actor, note):
        with self.connect() as connection:
            updated = self.execute(connection, """UPDATE invoices SET status = ?
                WHERE run_id = ? AND id = ? AND status = 'needs_review'""", (status, run_id, invoice_id))
            if updated.rowcount != 1:
                current = self.execute(connection, "SELECT status FROM invoices WHERE run_id = ? AND id = ?",
                                       (run_id, invoice_id)).fetchone()
                if current is None:
                    raise KeyError(invoice_id)
                raise ReviewConflict("This invoice has already been matched or reviewed.")
            self.add_event(connection, run_id, invoice_id, actor, status, note, timestamp())
