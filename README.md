# MatchTrail

MatchTrail compares purchase orders, goods receipts, and vendor invoices at the PO-line level. It automatically matches clean invoices, sends exceptions to a review queue with the numbers that triggered each finding, and records reviewer decisions with a timestamp and note.

**[Try the live demo](https://aditya-madhu.github.io/matchtrail/)** · No sign-in required.

The demo opens with 12 sample invoices. Open **INV-1081** in the review queue to compare the 80 units billed with the 60 units received, then record a decision and export the result. You can also select your own CSVs. The matching engine runs in the browser, and the run and review history are saved in that browser.

## Run locally

From this directory with Python 3.11 or newer:

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m uvicorn reconciliation.app:app --host 127.0.0.1 --port 8766
```

Open [MatchTrail](http://127.0.0.1:8766). The first visit loads the bundled sample into the local SQLite database. Set `INVOICE_DB_PATH` to customize the default path, `data/reconciliation.sqlite3`. The [OpenAPI console](http://127.0.0.1:8766/docs) documents the import, run, review, and export endpoints.

To use PostgreSQL, install `requirements-postgres.txt`, create an empty database, and set `DATABASE_URL` to its PostgreSQL connection string before starting the server. The app creates its tables on startup. The SQLite path is the default for the standalone demo.

## Try the workflow

1. Open the sample run. It contains 12 invoices, with seven automatic matches and five exceptions.
2. Open **INV-1081** in the review queue. It bills 80 units, while two receipts total 60.
3. Record a rejection with a reviewer name and a note. The invoice leaves the open queue, and the decision appears in **Audit history**.
4. Export the run to CSV. It includes the original findings plus the decision, reviewer, timestamp, and note.

The sample also includes a multi-line invoice, a price mismatch, two documents with the same vendor invoice number, and an invoice whose PO has no receipts.

## Import format

| File | Required columns |
| --- | --- |
| Purchase orders | `po_number,po_line,vendor,sku,ordered_qty,unit_price,currency` |
| Goods receipts | `receipt_id,po_number,po_line,received_qty` |
| Vendor invoices | `invoice_id,invoice_number,invoice_date,vendor,po_number,po_line,sku,billed_qty,unit_price,currency` |

The UI downloads all three templates together. The importer accepts UTF-8 CSVs with up to 10,000 data rows and 2 MiB per file. Dates use `YYYY-MM-DD`. Quantities are positive decimals and prices are nonnegative decimals, each with up to four decimal places. A receipt file may contain headers only. Use the same `invoice_id` on every line of one invoice and a different `invoice_id` for each separately received document. Vendor names are compared without case.

Matching uses exact unit prices and exact currency codes. Receipt quantities and valid, non-duplicate billed quantities are summed by PO line across the snapshot. If multiple invoices jointly exceed the received or ordered quantity, each affected invoice is flagged for review. Duplicate detection uses vendor plus invoice number and flags every document in the duplicate group. Review preserves the original findings. Each exception accepts one terminal decision. An identical upload reopens its existing run and preserves decisions.

The application reviews each uploaded snapshot independently. Include the relevant billing and receipt history in each upload. It records reviewer names as entered and runs as a single trusted local workspace.

## Checks

```powershell
python -m unittest discover -s tests -v
```

GitHub Actions builds and deploys the public demo to GitHub Pages. To preview that version locally, run `python demo/build.py _site` and then `python -m http.server 8768 --directory _site`.
