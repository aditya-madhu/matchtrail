from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from reconciliation.matching import SCHEMAS, reconcile, snapshot_id
from reconciliation.store import ReviewConflict, Store

SAMPLE = Path(__file__).resolve().parents[1] / "sample"


def sample_data():
    return {kind: (SAMPLE / f"{kind}.csv").read_bytes() for kind in SCHEMAS}


class MatchingTests(TestCase):
    def test_sample_matches_and_expected_findings(self):
        invoices, counts = reconcile(sample_data())
        by_id = {invoice["id"]: invoice for invoice in invoices}
        self.assertEqual(13, counts["invoices"])
        self.assertEqual(7, sum(not invoice["issues"] for invoice in invoices))
        self.assertEqual(["Partial delivery"], by_id["DOC-102"]["issues"])
        self.assertEqual("60", by_id["DOC-102"]["lines"][0]["received_qty"])
        self.assertEqual("2940", by_id["DOC-103"]["amount"])
        self.assertEqual(["Price mismatch"], by_id["DOC-105"]["issues"])
        self.assertEqual(["Duplicate invoice"], by_id["DOC-106"]["issues"])
        self.assertEqual(["Duplicate invoice"], by_id["DOC-107"]["issues"])
        self.assertEqual(["Missing receipt"], by_id["DOC-111"]["issues"])

    def test_two_invoices_cannot_each_claim_the_same_receipt(self):
        inputs = sample_data()
        inputs["invoices"] = (
            ",".join(SCHEMAS["invoices"]) + "\n"
            "A,INV-A,2026-12-06,Northstar Supply,PO-2402,1,CHAIN-40,40,62,USD\n"
            "B,INV-B,2026-12-06,Northstar Supply,PO-2402,1,CHAIN-40,35,62,USD\n"
        ).encode()
        invoices, _ = reconcile(inputs)
        self.assertEqual([["Partial delivery"], ["Partial delivery"]], [invoice["issues"] for invoice in invoices])
        self.assertEqual("75", invoices[1]["lines"][0]["snapshot_billed_qty"])

    def test_bad_input_yields_a_source_row(self):
        inputs = sample_data()
        inputs["invoices"] = inputs["invoices"].replace(b"2026-12-07", b"2026-02-30", 1)
        with self.assertRaisesRegex(ValueError, r"invoices\.csv, row 2: invoice_date"):
            reconcile(inputs)


class StoreTests(TestCase):
    def test_concurrent_review_has_one_winner_and_reimport_keeps_it(self):
        inputs = sample_data()
        invoices, counts = reconcile(inputs)
        run_id = snapshot_id(inputs)
        sources = {name: f"{name}.csv" for name in inputs}
        with TemporaryDirectory() as temporary:
            store = Store(Path(temporary) / "test.sqlite3")
            store.initialize()
            self.assertTrue(store.create_run(run_id, "demo", sources, counts, invoices))

            def decide(status):
                try:
                    store.review(run_id, "DOC-102", status, "Kim", "Checked purchase and receipt records.")
                except ReviewConflict:
                    return None
                return status

            with ThreadPoolExecutor(2) as executor:
                outcomes = list(executor.map(decide, ["approved", "rejected"]))
            self.assertEqual(1, outcomes.count(None))
            self.assertFalse(store.create_run(run_id, "import", sources, counts, invoices))
            saved = store.get_run(run_id)
            self.assertEqual(2, len(saved["events"]))
            self.assertIn(saved["events"][0]["action"], outcomes)
            self.assertEqual(saved["events"][0]["action"], saved["invoices"][1]["status"])
