<h1 align="center">MatchTrail</h1>

<p align="center"><strong>Three-way invoice reconciliation for accounts payable</strong></p>

<p align="center">
  <a href="https://aditya-madhu.github.io/matchtrail/"><strong>Open the live demo ↗</strong></a>
  &nbsp;·&nbsp; <a href="#try-the-workflow">Try the workflow</a>
  &nbsp;·&nbsp; <a href="#run-locally">Run locally</a>
</p>

<p align="center">
  <a href="https://github.com/aditya-madhu/matchtrail/actions/workflows/pages.yml"><img src="https://github.com/aditya-madhu/matchtrail/actions/workflows/pages.yml/badge.svg?branch=main" alt="Demo deployment workflow status"></a>
</p>

MatchTrail checks whether a vendor billed for what was ordered and received. It matches clean invoices automatically and gives reviewers the quantities, prices, and source references behind each exception.

[![MatchTrail dashboard showing 12 sample invoices, 7 automatic matches, and 5 exceptions](docs/images/dashboard.jpg)](https://aditya-madhu.github.io/matchtrail/)

## Try the workflow

The [live demo](https://aditya-madhu.github.io/matchtrail/) opens with **12 sample invoices, 7 automatic matches, and 5 exceptions**. No sign-in is required.

| Step | What to look for |
| --- | --- |
| Open **INV-1081** in **Review queue** | The PO and invoice both show 80 units. Two goods receipts add up to 60. |
| Record a decision | Choose **Reject invoice**, enter a reviewer name, and note the 20-unit shortfall. |
| Open **Audit history**, then **Export CSV** | The audit entry records who decided and why. The CSV includes the decision alongside the original finding. |

<details>
<summary>See the invoice review screen</summary>

<p><img src="docs/images/invoice-review.jpg" width="530" alt="Invoice INV-1081 showing 80 units ordered, 60 received, 80 billed, and the review decision form"></p>

</details>

## How it works

```mermaid
flowchart LR
    PO["Purchase orders"] --> Match["Compare each PO line"]
    GR["Goods receipts"] --> Match
    INV["Vendor invoices"] --> Match
    Match -->|Passes checks| Cleared["Auto-matched"]
    Match -->|Finding raised| Queue["Exception review"]
    Queue --> Audit["Decision and audit entry"]
    Cleared --> Export["CSV results"]
    Audit --> Export
```

- **Line-level checks** flag duplicate invoices, price and currency mismatches, missing PO lines, missing receipts, partial deliveries, and overbilling.
- **Quantity checks** add up receipts and eligible invoices against each PO line. Two invoices that jointly exceed received quantities both go to review.
- **Repeat imports** reopen the same run for identical input files and keep its decisions. Each exception accepts one final decision with a reviewer, note, and timestamp.

| Mode | Stack | Storage |
| --- | --- | --- |
| Public demo | JavaScript UI, Python matching in a Pyodide worker, GitHub Pages | Runs and reviews saved in the visitor's browser. CSVs are processed there. |
| Local app | FastAPI, Python matching, JavaScript UI | SQLite by default, with optional PostgreSQL. |

## Run locally

Use Python 3.11 or newer from the repository root.

**Windows PowerShell**

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m uvicorn reconciliation.app:app --host 127.0.0.1 --port 8766
```

**macOS and Linux**

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m uvicorn reconciliation.app:app --host 127.0.0.1 --port 8766
```

Open [MatchTrail](http://127.0.0.1:8766). The first visit loads the bundled sample into the local SQLite database. Set `INVOICE_DB_PATH` to customize the default path, `data/reconciliation.sqlite3`. The [OpenAPI console](http://127.0.0.1:8766/docs) documents the import, run, review, and export endpoints.

To use PostgreSQL, install `requirements-postgres.txt`, create an empty database, and set `DATABASE_URL` to its PostgreSQL connection string before starting the server. The app creates its tables on startup. The SQLite path is the default for the standalone demo.

## Import format

Start with the [sample CSVs](https://aditya-madhu.github.io/matchtrail/assets/matchtrail-sample.zip). Include the relevant invoice and receipt history in each upload because runs are evaluated independently.

<details>
<summary>CSV columns and matching rules</summary>

| File | Required columns |
| --- | --- |
| Purchase orders | `po_number,po_line,vendor,sku,ordered_qty,unit_price,currency` |
| Goods receipts | `receipt_id,po_number,po_line,received_qty` |
| Vendor invoices | `invoice_id,invoice_number,invoice_date,vendor,po_number,po_line,sku,billed_qty,unit_price,currency` |

The UI downloads all three templates together. The importer accepts UTF-8 CSVs with up to 10,000 data rows and 2 MiB per file. Dates use `YYYY-MM-DD`. Quantities are positive decimals and prices are nonnegative decimals, each with up to four decimal places. A receipt file may contain headers only. Use the same `invoice_id` on every line of one invoice and a different `invoice_id` for each separately received document. Vendor names are compared without case.

Matching compares exact unit prices and currency codes. It sums receipt quantities and valid, non-duplicate billed quantities by PO line. Duplicate detection uses vendor plus invoice number and flags every document in the duplicate group.

</details>

The local app runs as a single trusted workspace and records reviewer names as entered.

## Checks

Stop the local server with `Ctrl+C`. On macOS or Linux, use `python` in the activated environment in place of `.\.venv\Scripts\python.exe` below.

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

GitHub Actions builds and deploys the public demo to GitHub Pages. To preview that version locally, run `python demo/build.py _site` and then `python -m http.server 8768 --bind 127.0.0.1 --directory _site`.
