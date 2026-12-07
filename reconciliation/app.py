"""Local reconciliation UI and API."""

import csv
import io
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

from .matching import MAX_UPLOAD, SCHEMAS, reconcile, snapshot_id
from .store import ReviewConflict, Store

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
SAMPLE = ROOT.parent / "sample"


class Review(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    invoice_id: str = Field(min_length=1, max_length=120)
    decision: Literal["approved", "rejected"]
    actor: str = Field(min_length=1, max_length=80)
    note: str = Field(min_length=1, max_length=500)


def csv_text(value):
    return "'" + value if value.lstrip().startswith(("=", "+", "-", "@")) else value


def create_app(store=None):
    store = store or Store()

    @asynccontextmanager
    async def lifespan(_app):
        store.initialize()
        yield

    app = FastAPI(title="Ledgerline API", version="1.0", lifespan=lifespan)
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    def get_run(run_id):
        run = store.get_run(run_id)
        if run is None:
            raise HTTPException(404, "Reconciliation run was not found.")
        return run

    def save_run(inputs, names, kind):
        try:
            invoices, counts = reconcile(inputs)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        run_id = snapshot_id(inputs)
        created = store.create_run(run_id, kind, names, counts, invoices)
        return {"run": get_run(run_id), "created": created}

    @app.get("/", include_in_schema=False)
    def home():
        return FileResponse(STATIC / "index.html")

    @app.get("/api/runs")
    def runs():
        return store.list_runs()

    @app.post("/api/runs/demo")
    def demo():
        names = {kind: f"{kind}.csv" for kind in SCHEMAS}
        return save_run({kind: (SAMPLE / name).read_bytes() for kind, name in names.items()}, names, "demo")

    @app.get("/api/sample.zip", response_class=Response)
    def sample():
        archive = io.BytesIO()
        with ZipFile(archive, "w", ZIP_DEFLATED) as bundle:
            for kind in SCHEMAS:
                filename = f"{kind}.csv"
                bundle.writestr(filename, (SAMPLE / filename).read_bytes())
        return Response(archive.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="ledgerline-sample.zip"'})

    @app.post("/api/runs")
    def upload(orders: UploadFile = File(), receipts: UploadFile = File(), invoices: UploadFile = File()):
        inputs, names = {}, {}
        for kind, upload_file in zip(SCHEMAS, (orders, receipts, invoices)):
            inputs[kind] = upload_file.file.read(MAX_UPLOAD + 1)
            if len(inputs[kind]) > MAX_UPLOAD:
                raise HTTPException(413, f"{kind}.csv exceeds the 2 MB file limit.")
            names[kind] = (upload_file.filename or f"{kind}.csv").replace("\\", "/").split("/")[-1][:120]
        return save_run(inputs, names, "import")

    @app.get("/api/runs/{run_id}")
    def detail(run_id: str):
        return get_run(run_id)

    @app.post("/api/runs/{run_id}/review")
    def review(run_id: str, review: Review):
        try:
            store.review(run_id, review.invoice_id, review.decision, review.actor, review.note)
        except KeyError as exc:
            raise HTTPException(404, "Invoice was not found.") from exc
        except ReviewConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        return get_run(run_id)

    @app.get("/api/runs/{run_id}/results.csv", response_class=Response)
    def export(run_id: str):
        run = get_run(run_id)
        out = io.StringIO(newline="")
        writer = csv.writer(out)
        writer.writerow(("invoice_id", "invoice_number", "date", "vendor", "purchase_orders", "currency",
                         "amount", "status", "findings", "reviewer", "reviewed_at", "review_note"))
        reviews = {event["invoice_id"]: event for event in run["events"] if event["invoice_id"] is not None}
        for invoice in run["invoices"]:
            review = reviews.get(invoice["id"], {})
            writer.writerow(map(csv_text, (
                invoice["id"], invoice["number"], invoice["date"], invoice["vendor"],
                ", ".join(invoice["po_numbers"]), invoice["currency"], invoice["amount"],
                invoice["status"], "; ".join(invoice["issues"]), review.get("actor", ""),
                review.get("created_at", ""), review.get("note", ""),
            )))
        return Response(out.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": 'attachment; filename="ledgerline-results.csv"'})

    return app


app = create_app()
