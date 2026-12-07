"""Parse one procurement snapshot and reconcile its invoice lines."""

import csv
import hashlib
import io
import re
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal, localcontext

SCHEMAS = {
    "orders": ("po_number", "po_line", "vendor", "sku", "ordered_qty", "unit_price", "currency"),
    "receipts": ("receipt_id", "po_number", "po_line", "received_qty"),
    "invoices": (
        "invoice_id", "invoice_number", "invoice_date", "vendor", "po_number", "po_line",
        "sku", "billed_qty", "unit_price", "currency",
    ),
}
MAX_UPLOAD = 2 * 1024 * 1024
MAX_ROWS = 10_000
ZERO = Decimal(0)
NUMERIC = re.compile(r"[0-9]{1,9}(?:\.[0-9]{1,4})?")
CURRENCY = re.compile(r"[A-Z]{3}")


def parse_csv(kind, data):
    columns = SCHEMAS[kind]
    try:
        decoded = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError(f"{kind}.csv must use UTF-8 encoding.") from exc
    if "\x00" in decoded:
        raise ValueError(f"{kind}.csv contains a null character.")
    reader = csv.DictReader(io.StringIO(decoded, newline=""), strict=True)
    try:
        headers = reader.fieldnames
        if headers is None or len(headers) != len(columns) or set(headers) != set(columns):
            raise ValueError(f"{kind}.csv needs these columns: {', '.join(columns)}.")
        rows = []
        for row in reader:
            line = reader.line_num
            try:
                if None in row or any(value is None for value in row.values()):
                    raise ValueError("Row has the wrong number of fields.")
                rows.append(normalize_row({name: value.strip() for name, value in row.items()}))
            except ValueError as exc:
                raise ValueError(f"{kind}.csv, row {line}: {exc}") from exc
            if len(rows) > MAX_ROWS:
                raise ValueError(f"{kind}.csv exceeds {MAX_ROWS:,} data rows.")
    except csv.Error as exc:
        raise ValueError(f"{kind}.csv, row {reader.line_num}: {exc}") from exc
    if kind != "receipts" and not rows:
        raise ValueError(f"{kind}.csv must contain at least one data row.")
    return rows


def normalize_row(row):
    for field, value in row.items():
        if not value or len(value) > 120 or any(ord(char) < 32 for char in value):
            raise ValueError(f"{field} must contain 1–120 printable characters.")
        if field in {"ordered_qty", "received_qty", "billed_qty", "unit_price"}:
            if not NUMERIC.fullmatch(value):
                raise ValueError(f"{field} needs a nonnegative decimal with up to four decimal places.")
            number = Decimal(value)
            if field != "unit_price" and number <= ZERO:
                raise ValueError(f"{field} must be greater than zero.")
            row[field] = number
        elif field == "currency":
            row[field] = value.upper()
            if not CURRENCY.fullmatch(row[field]):
                raise ValueError("currency must be a three-letter code.")
        elif field == "invoice_date":
            try:
                day = date.fromisoformat(value)
                if day.isoformat() != value:
                    raise ValueError
            except ValueError as exc:
                raise ValueError("invoice_date must use YYYY-MM-DD.") from exc
        elif field in {"invoice_id", "invoice_number", "po_number", "po_line", "receipt_id", "sku"}:
            row[field] = value.upper()
    return row


def po_key(row):
    return row["po_number"], row["po_line"]


def snapshot_id(inputs):
    digest = hashlib.sha256()
    for kind in SCHEMAS:
        data = inputs[kind]
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)
    return digest.hexdigest()


def unique_index(rows, key, source):
    index = {}
    for row in rows:
        identifier = key(row)
        if identifier in index:
            raise ValueError(f"{source} contains a repeated key: {' / '.join(identifier)}.")
        index[identifier] = row
    return index


def invoice_header(row):
    return row["vendor"].casefold(), row["invoice_number"], row["invoice_date"], row["currency"]


def reconcile(inputs):
    tables = {kind: parse_csv(kind, inputs[kind]) for kind in SCHEMAS}
    orders = unique_index(tables["orders"], po_key, "orders.csv")
    receipts = unique_index(tables["receipts"], lambda row: (row["receipt_id"], *po_key(row)), "receipts.csv")
    received = defaultdict(lambda: ZERO)
    for receipt in receipts.values():
        key = po_key(receipt)
        if key not in orders:
            raise ValueError(f"receipts.csv references unknown PO line: {' / '.join(key)}.")
        received[key] += receipt["received_qty"]

    documents = defaultdict(list)
    for row in tables["invoices"]:
        document = documents[row["invoice_id"]]
        if document and invoice_header(row) != invoice_header(document[0]):
            raise ValueError(f"invoices.csv has conflicting header details for {row['invoice_id']}.")
        document.append(row)

    duplicates = Counter(invoice_header(rows[0])[:2] for rows in documents.values())
    billed = defaultdict(lambda: ZERO)
    for rows in documents.values():
        if duplicates[invoice_header(rows[0])[:2]] > 1:
            continue
        for row in rows:
            order = orders.get(po_key(row))
            if order and row["vendor"].casefold() == order["vendor"].casefold() and row["sku"] == order["sku"]:
                billed[po_key(row)] += row["billed_qty"]

    results = []
    for invoice_id, rows in documents.items():
        header = rows[0]
        duplicate = duplicates[invoice_header(header)[:2]] > 1
        lines = []
        for row in rows:
            key = po_key(row)
            lines.append(compare_line(row, orders.get(key), received[key], billed[key], duplicate))
        issues = list(dict.fromkeys(issue for line in lines for issue in line["issues"]))
        with localcontext(prec=40):
            amount = sum((row["billed_qty"] * row["unit_price"] for row in rows), ZERO)
        results.append({
            "id": invoice_id, "number": header["invoice_number"], "date": header["invoice_date"],
            "vendor": header["vendor"], "currency": header["currency"],
            "amount": plain(amount),
            "po_numbers": list(dict.fromkeys(row["po_number"] for row in rows)),
            "issues": issues, "lines": lines,
        })
    return results, {kind: len(rows) for kind, rows in tables.items()}


def compare_line(row, order, received, billed, duplicate):
    issues = ["Duplicate invoice"] if duplicate else []
    if order is None:
        issues.append("Missing purchase order")
    else:
        if row["vendor"].casefold() != order["vendor"].casefold():
            issues.append("Vendor mismatch")
        if row["sku"] != order["sku"]:
            issues.append("Item mismatch")
        if row["currency"] != order["currency"]:
            issues.append("Currency mismatch")
        elif row["unit_price"] != order["unit_price"]:
            issues.append("Price mismatch")
        applicable_billed = max(row["billed_qty"], billed)
        if applicable_billed > order["ordered_qty"]:
            issues.append("Overbilled quantity")
        if received == ZERO:
            issues.append("Missing receipt")
        elif applicable_billed > received:
            issues.append("Partial delivery")
    return {
        "po_number": row["po_number"], "po_line": row["po_line"], "sku": row["sku"],
        "billed_qty": plain(row["billed_qty"]), "unit_price": plain(row["unit_price"]),
        "ordered_qty": plain(order["ordered_qty"]) if order else None,
        "po_price": plain(order["unit_price"]) if order else None,
        "po_currency": order["currency"] if order else None,
        "po_vendor": order["vendor"] if order else None, "po_sku": order["sku"] if order else None,
        "received_qty": plain(received) if order else None, "snapshot_billed_qty": plain(billed) if order else None,
        "issues": issues,
    }


def plain(number):
    value = format(number, "f")
    return value.rstrip("0").rstrip(".") if "." in value else value
