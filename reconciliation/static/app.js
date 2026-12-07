"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const view = $("#view");
const runSelect = $("#run-select");
const importDialog = $("#import-dialog");
const detailDialog = $("#detail-dialog");
const importForm = $("#import-form");
const statusLabels = {
  matched: "Matched", needs_review: "Needs review", approved: "Approved", rejected: "Rejected",
};
const sourceLabels = { orders: "Purchase orders", receipts: "Goods receipts", invoices: "Vendor invoices" };
const colors = { matched: "#4b9572", needs_review: "#e5aa5d", approved: "#9cc9aa", rejected: "#c66359" };
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });
const timeFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
const PAGE_SIZE = 8;
const SCALE = 100000000n;
const state = { run: null, view: "overview", query: "", status: "", issue: "", page: 1 };

function escape(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (character) => entities[character]);
}

function dateLabel(value) {
  return dateFormat.format(new Date(value + "T12:00:00"));
}

function money(amount, currency) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(amount);
}

function sumAmounts(invoices) {
  return invoices.reduce((sum, invoice) => {
    const [whole, fraction = ""] = invoice.amount.split(".");
    return sum + BigInt(whole) * SCALE + BigInt(fraction.padEnd(8, "0"));
  }, 0n);
}

function scaledAmount(total) {
  return (total / SCALE) + "." + (total % SCALE).toString().padStart(8, "0");
}

function badge(status) {
  return `<span class="tag ${status}">${statusLabels[status]}</span>`;
}

function notify(message, error = false) {
  const notice = $("#notice");
  notice.textContent = message;
  notice.classList.toggle("error", error);
  notice.hidden = !message;
}

async function api(path, options) {
  if (window.ledgerlineDemo) return window.ledgerlineDemo.request(path, options);
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const detail = body?.detail;
    const message = typeof detail === "string" ? detail : detail?.[0]?.msg;
    const error = new Error(message || "The request failed. Try again.");
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function runPath(run = state.run) {
  return "/api/runs/" + encodeURIComponent(run.id);
}

async function loadRunOptions() {
  const runs = await api("/api/runs");
  runSelect.replaceChildren(...runs.map((run) => new Option(
    run.kind === "demo" ? "Sample reconciliation" : "Import · " + timeFormat.format(new Date(run.created_at)),
    run.id,
  )));
  if (state.run) runSelect.value = state.run.id;
  runSelect.disabled = runs.length === 0;
  return runs;
}

function useRun(run) {
  state.run = run;
  state.query = "";
  state.status = "";
  state.issue = "";
  state.page = 1;
  render();
}

function counts(invoices) {
  const totals = { matched: 0, needs_review: 0, approved: 0, rejected: 0 };
  invoices.forEach((invoice) => totals[invoice.status]++);
  return totals;
}

function metric(label, value, description, icon, tone = "") {
  return `<article class="card metric"><span class="metric-label">${label}</span>
      <span class="metric-icon ${tone}" aria-hidden="true">${icon}</span>
      <strong>${escape(value)}</strong><small>${description}</small></article>`;
}

function metrics(invoices, totals) {
  const flagged = invoices.filter((invoice) => invoice.status === "needs_review");
  const currencies = [...new Set(flagged.map((invoice) => invoice.currency))];
  const exposure = currencies.length > 1 ? "Multiple currencies"
    : currencies.length ? money(scaledAmount(sumAmounts(flagged)), currencies[0]) : "0";
  return `<section class="metrics" aria-label="Run totals">
    ${metric("Invoices processed", invoices.length, "Across this reconciliation run", "▤")}
    ${metric("Three-way matched", totals.matched, "Cleared automatically", "✓", "green")}
    ${metric("Needs review", totals.needs_review, "Waiting for a decision", "!", "amber")}
    ${metric("Amount in review", exposure, "Gross value of open invoices", "≋")}
  </section>`;
}

function matchSummary(invoices, totals) {
  const size = invoices.length;
  let cursor = 0;
  const stops = Object.keys(colors).filter((status) => totals[status]).map((status) => {
    const start = cursor;
    cursor += 100 * totals[status] / size;
    return `${colors[status]} ${start}% ${cursor}%`;
  });
  const rate = size ? Math.round(100 * totals.matched / size) : 0;
  const legend = Object.keys(colors).map((status) => `<div>
    <span class="legend-dot" aria-hidden="true" style="color:${colors[status]}"></span>
    ${statusLabels[status]}<strong>${totals[status]}</strong></div>`).join("");
  return `<section class="card"><div class="card-heading"><h2>Match summary</h2><p>Invoice status in this run</p></div>
    <div class="ring" style="background:${stops.length ? "conic-gradient(" + stops.join(",") + ")" : "#e8eee8"}">
      <strong>${rate}%<small>Auto-matched</small></strong>
    </div><div class="legend">${legend}</div></section>`;
}

function sourceSummary(run) {
  const files = Object.entries(sourceLabels).map(([key, label]) => `<div>
    <span class="source-icon" aria-hidden="true">▤</span>
    <span class="source-name">${label}<small>${escape(run.sources[key])}</small></span>
    <strong title="Data rows">${run.counts[key].toLocaleString("en")}</strong>
  </div>`).join("");
  return `<section class="card"><div class="card-heading"><h2>Run sources</h2>
    <p>${run.kind === "demo" ? "Sample data" : "Uploaded CSVs"}</p></div><div class="sources">${files}</div></section>`;
}

function options(values, selected) {
  return values.map(([value, label]) =>
    `<option value="${escape(value)}"${value === selected ? " selected" : ""}>${escape(label)}</option>`).join("");
}

function invoicesCard(isQueue, invoices) {
  const issues = [...new Set(invoices.flatMap((invoice) => invoice.issues))].sort();
  return `<section class="card" aria-labelledby="invoices-title">
    <div class="card-heading"><h2 id="invoices-title">${isQueue ? "Open exceptions" : "Invoice activity"}</h2>
    <p>Open an invoice to see its PO, receipt, and invoice comparison.</p></div>
    <div class="filters">
      <label class="search"><span aria-hidden="true">⌕</span>
        <input id="invoice-search" type="search" aria-label="Search invoices" placeholder="Search invoice, vendor, PO…" value="${escape(state.query)}">
      </label>
      ${isQueue ? "" : `<select id="status-filter" aria-label="Invoice status">${options(
        [["", "All statuses"], ...Object.entries(statusLabels)], state.status,
      )}</select>`}
      <select id="issue-filter" aria-label="Finding">${options(
        [["", "All findings"], ...issues.map((issue) => [issue, issue])], state.issue,
      )}</select>
    </div>
    <div id="invoice-results"></div>
  </section>`;
}

function renderTable() {
  const result = $("#invoice-results");
  if (!result) return;
  const query = state.query.trim().toLowerCase();
  const status = state.view === "queue" ? "needs_review" : state.status;
  const invoices = state.run.invoices.filter((invoice) => (
    (!status || invoice.status === status) &&
    (!state.issue || invoice.issues.includes(state.issue)) &&
    [invoice.number, invoice.id, invoice.vendor, ...invoice.po_numbers].some((value) => value.toLowerCase().includes(query))
  ));
  const pages = Math.max(1, Math.ceil(invoices.length / PAGE_SIZE));
  state.page = Math.min(state.page, pages);
  const start = (state.page - 1) * PAGE_SIZE;
  const rows = invoices.slice(start, start + PAGE_SIZE).map((invoice) => `<tr>
    <td><button type="button" class="invoice-link" data-invoice="${escape(invoice.id)}"${invoice.issues.includes("Duplicate invoice") ? ` aria-label="${escape(invoice.number)} (${escape(invoice.id)})"` : ""}>${escape(invoice.number)}</button>
      <small class="row-meta">${dateLabel(invoice.date)}</small></td>
    <td>${escape(invoice.vendor)}</td>
    <td>${escape(invoice.po_numbers[0])}${invoice.po_numbers.length > 1 ? ` +${invoice.po_numbers.length - 1}` : ""}</td>
    <td>${money(invoice.amount, invoice.currency)} <small>${invoice.currency}</small></td>
    <td>${badge(invoice.status)}</td>
    <td>${escape(invoice.issues[0] || "—")}${invoice.issues.length > 1 ? ` +${invoice.issues.length - 1}` : ""}</td>
  </tr>`).join("");
  if (!rows) {
    result.innerHTML = '<div class="empty" role="status">No invoices match this view.</div>';
    return;
  }
  result.innerHTML = `<div class="table-wrap"><table class="invoice-table" aria-label="Reconciled invoices">
    <thead><tr><th scope="col">Invoice</th><th scope="col">Vendor</th><th scope="col">Purchase order</th>
    <th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Finding</th></tr></thead><tbody>${rows}</tbody>
    </table></div><div class="table-footer">
    <span role="status">Showing ${start + 1}–${Math.min(start + PAGE_SIZE, invoices.length)} of ${invoices.length}</span>
    <div class="pager"><button type="button" class="icon-button" aria-label="Previous page" data-page="previous" ${state.page === 1 ? "disabled" : ""}>‹</button>
    <span>${state.page} / ${pages}</span>
    <button type="button" class="icon-button" aria-label="Next page" data-page="next" ${state.page === pages ? "disabled" : ""}>›</button></div></div>`;
}

function audit(events) {
  const entries = events.map((event) => `<li><div>
    <strong>${event.action === "reconciled" ? "Reconciliation completed"
      : escape(event.invoice_number) + " · " + statusLabels[event.action]}</strong>
    <p>${escape(event.actor)} · ${escape(event.note)}</p>
    </div><time datetime="${escape(event.created_at)}">${timeFormat.format(new Date(event.created_at))}</time></li>`).join("");
  return `<section class="card"><div class="card-heading"><h2>Run events</h2>
    <p>Imports and recorded review decisions for this run.</p></div><ol class="audit-list">${entries}</ol></section>`;
}

const views = {
  overview: ["Overview", "Invoice reconciliation", "Compare purchase orders, receipts, and invoices in one place."],
  queue: ["Review queue", "Review queue", "Investigate flagged invoices and record a decision."],
  audit: ["Audit history", "Audit history", "Trace the reconciliation and its review decisions."],
};

function render() {
  const [label, title, description] = views[state.view];
  $("#crumb").textContent = label;
  $("#page-title").textContent = title;
  $("#page-caption").textContent = description;
  document.querySelectorAll("[data-view]").forEach((button) => {
    const active = button.dataset.view === state.view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  const run = state.run;
  const exportLink = $("#export-link");
  exportLink.hidden = !run;
  if (!run) {
    view.innerHTML = '<section class="card message">Import your three CSV files to start a reconciliation run.</section>';
    return;
  }
  if (window.ledgerlineDemo) {
    window.ledgerlineDemo.setExport(exportLink, run);
  } else {
    exportLink.href = runPath() + "/results.csv";
  }
  const invoices = run.invoices;
  const totals = counts(invoices);
  $("#nav-count").textContent = totals.needs_review;
  $("#nav-count").hidden = totals.needs_review === 0;
  view.setAttribute("aria-busy", "false");

  if (state.view === "overview") {
    view.innerHTML = metrics(invoices, totals) + `<div class="columns">
      ${invoicesCard(false, invoices)}<aside class="stack">${matchSummary(invoices, totals)}${sourceSummary(run)}</aside></div>`;
  } else if (state.view === "queue") {
    view.innerHTML = invoicesCard(true, invoices.filter((invoice) => invoice.status === "needs_review"));
  } else {
    view.innerHTML = audit(run.events);
  }
  renderTable();
}

function lineCard(line, currency) {
  const findings = line.issues.map((issue) => `<span class="tag needs_review">${escape(issue)}</span>`).join("");
  const orderEvidence = line.po_price === null ? "Purchase order line unavailable"
    : `PO: ${escape(line.po_vendor)} · ${escape(line.po_sku)} · ${money(line.po_price, line.po_currency)} ${line.po_currency} per unit`;
  return `<article class="line-card"><h3>${escape(line.po_number)} / Line ${escape(line.po_line)} · ${escape(line.sku)}</h3>
    <div class="findings">${findings || badge("matched")}</div>
    <p>Quantity · Ordered ${line.ordered_qty ?? "—"} · Received ${line.received_qty ?? "—"} · Billed on this line ${line.billed_qty}</p>
    ${line.snapshot_billed_qty === null ? "" : `<p>Snapshot billed quantity (excluding duplicates) · ${line.snapshot_billed_qty}</p>`}
    <p>Invoice: ${money(line.unit_price, currency)} ${currency} per unit</p><p>${orderEvidence}</p></article>`;
}

function openInvoice(id) {
  const invoice = state.run.invoices.find((entry) => entry.id === id);
  if (!invoice) return;
  const decision = state.run.events.find((event) => event.invoice_id === id);
  $("#drawer-body").innerHTML = `<div class="dialog-head"><div>
    <h2 id="drawer-title">${escape(invoice.number)}</h2>
    <p>${escape(invoice.vendor)} · ${dateLabel(invoice.date)} · ${escape(id)}</p></div>
    <button type="button" class="icon-button" data-close aria-label="Close invoice" autofocus>×</button></div>
    <div class="drawer-content"><div class="invoice-summary">
      <strong>${money(invoice.amount, invoice.currency)} ${invoice.currency}</strong>${badge(invoice.status)}</div>
      <h2>Line comparison</h2>${invoice.lines.map((line) => lineCard(line, invoice.currency)).join("")}
      ${invoice.status === "needs_review" ? `<form class="review-form" id="review-form">
        <h2>Record a decision</h2>
        <label>Decision<select name="decision" required>
          <option value="">Choose a decision</option><option value="approved">Approve exception</option>
          <option value="rejected">Reject invoice</option></select></label>
        <label>Reviewer<input name="actor" required maxlength="80" autocomplete="name"></label>
        <label>Review note<textarea name="note" required maxlength="500"></textarea></label>
        <p class="form-error" role="alert" hidden></p>
        <button class="button primary" type="submit">Save decision</button>
      </form>` : ""}
      ${decision ? `<p class="review-record"><strong>${escape(decision.actor)}</strong> · ${timeFormat.format(new Date(decision.created_at))}
        <br>${escape(decision.note)}</p>` : ""}
    </div>`;
  if (!detailDialog.open) detailDialog.showModal();
  $("#review-form")?.addEventListener("submit", (event) => submitReview(event, id));
}

function formError(form, message) {
  const field = $(".form-error", form);
  field.textContent = message;
  field.hidden = !message;
}

async function submitReview(event, invoiceId) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $('button[type="submit"]', form);
  const run = state.run;
  formError(form, "");
  button.disabled = true;
  let update;
  try {
    update = await api(runPath(run) + "/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...Object.fromEntries(new FormData(form)), invoice_id: invoiceId }),
    });
  } catch (error) {
    if (error.status === 409) {
      try {
        update = await api(runPath(run));
      } catch {
        // Keep the original conflict message if the refresh also fails.
      }
      if (update) {
        state.run = update;
        render();
        if (detailDialog.open) openInvoice(invoiceId);
        notify(error.message, true);
        return;
      }
    }
    formError(form, error.message);
    return;
  } finally {
    button.disabled = false;
  }
  state.run = update;
  render();
  if (detailDialog.open) detailDialog.close();
  notify("Review decision saved to the audit history.");
}

function changeView(name) {
  state.view = name;
  state.query = "";
  state.status = "";
  state.issue = "";
  state.page = 1;
  notify("");
  render();
}

document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => changeView(button.dataset.view));
});

view.addEventListener("click", (event) => {
  const link = event.target.closest("[data-invoice]");
  if (link) openInvoice(link.dataset.invoice);
  const pager = event.target.closest("[data-page]");
  if (pager) {
    state.page += pager.dataset.page === "next" ? 1 : -1;
    renderTable();
    const buttons = [...view.querySelectorAll("[data-page]")];
    (buttons.find((button) => button.dataset.page === pager.dataset.page && !button.disabled) ||
      buttons.find((button) => !button.disabled))?.focus();
  }
});
view.addEventListener("input", (event) => {
  if (event.target.id !== "invoice-search") return;
  state.query = event.target.value;
  state.page = 1;
  renderTable();
});
view.addEventListener("change", (event) => {
  if (event.target.id === "status-filter") state.status = event.target.value;
  else if (event.target.id === "issue-filter") state.issue = event.target.value;
  else return;
  state.page = 1;
  renderTable();
});

runSelect.addEventListener("change", async () => {
  notify("");
  runSelect.disabled = true;
  try {
    const run = await api("/api/runs/" + encodeURIComponent(runSelect.value));
    useRun(run);
  } catch (error) {
    runSelect.value = state.run?.id || "";
    notify(error.message, true);
  } finally {
    runSelect.disabled = false;
  }
});

$("#open-import").addEventListener("click", () => {
  formError(importForm, "");
  importDialog.showModal();
});
for (const dialog of [importDialog, detailDialog]) {
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) dialog.close();
  });
}

importForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $('button[type="submit"]', importForm);
  button.disabled = true;
  formError(importForm, "");
  try {
    const { run, created } = await api("/api/runs", { method: "POST", body: new FormData(importForm) });
    state.view = "overview";
    useRun(run);
    importDialog.close();
    importForm.reset();
    notify(created ? "Reconciliation complete." : "These files already match an existing run. That run is now open.");
    await loadRunOptions();
  } catch (error) {
    if (importDialog.open) formError(importForm, error.message);
    else notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});

async function start() {
  try {
    const runs = await loadRunOptions();
    if (runs.length) {
      useRun(await api("/api/runs/" + encodeURIComponent(runs[0].id)));
    } else {
      const { run } = await api("/api/runs/demo", { method: "POST" });
      useRun(run);
      await loadRunOptions();
    }
  } catch (error) {
    render();
    notify(error.message, true);
  } finally {
    view.setAttribute("aria-busy", "false");
  }
}

start();
