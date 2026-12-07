"""Build a browser-only GitHub Pages bundle from the shared MatchTrail UI."""

import argparse
import json
import sys
from hashlib import sha256
from pathlib import Path
from shutil import copyfile
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from reconciliation.matching import SCHEMAS, reconcile, snapshot_id


def build(output):
    assets = output / "assets"
    assets.mkdir(parents=True, exist_ok=True)
    static = ROOT / "reconciliation" / "static"
    for name in ("style.css", "app.js"):
        copyfile(static / name, assets / name)
    for name in ("demo-api.js", "demo-worker.mjs"):
        copyfile(ROOT / "demo" / name, assets / name)
    copyfile(ROOT / "reconciliation" / "matching.py", assets / "matching.py")

    names = {kind: f"{kind}.csv" for kind in SCHEMAS}
    files = {kind: (ROOT / "sample" / name).read_bytes() for kind, name in names.items()}
    invoices, counts = reconcile(files)
    for invoice in invoices:
        invoice["status"] = "needs_review" if invoice["issues"] else "matched"
    sample_run = {
        "id": snapshot_id(files), "kind": "demo", "sources": names, "counts": counts, "invoices": invoices,
    }
    (assets / "sample-run.json").write_text(json.dumps(sample_run), encoding="utf-8")
    with ZipFile(assets / "matchtrail-sample.zip", "w", ZIP_DEFLATED) as archive:
        for kind, name in names.items():
            archive.writestr(name, files[kind])

    html = (static / "index.html").read_text(encoding="utf-8")
    html = html.replace("/static/", "./assets/").replace("/api/sample.zip", "./assets/matchtrail-sample.zip")
    html = html.replace(
        '  <script src="./assets/app.js" defer></script>',
        '  <script src="./assets/demo-api.js" defer></script>\n  <script src="./assets/app.js" defer></script>',
    )
    for name in ("demo-api.js", "app.js", "style.css"):
        fingerprint = sha256((assets / name).read_bytes()).hexdigest()[:12]
        html = html.replace(f"./assets/{name}", f"./assets/{name}?v={fingerprint}")
    html = html.replace("Local demo", "Public demo · Browser-only")
    html = html.replace(
        "Upload all three UTF-8 CSVs to compare a snapshot.",
        "Select all three UTF-8 CSVs. Files are processed in this browser.",
    )
    (output / "index.html").write_text(html, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Directory to write the static demo")
    build(parser.parse_args().output)
