"use strict";

(() => {
  const sourceNames = ["orders", "receipts", "invoices"];
  const maxFileBytes = 2 * 1024 * 1024;
  let database;
  let exportUrl;
  let worker;
  let requestId = 0;
  const pending = new Map();

  function fail(status, message) {
    return Object.assign(new Error(message), { status });
  }

  function openDatabase() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        // Retain the existing storage key so a rename preserves browser history.
        const request = indexedDB.open("ledgerline-public-demo", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("runs", { keyPath: "id" });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(fail(500, "Browser storage is unavailable for this demo."));
      });
    }
    return database;
  }

  async function transact(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("runs", mode);
      let result;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error || new Error("The browser could not save this change."));
      action(transaction.objectStore("runs"), (value) => { result = value; });
    });
  }

  function getRun(id) {
    return transact("readonly", (store, done) => {
      const read = store.get(id);
      read.onsuccess = () => done(read.result);
    }).then((run) => {
      if (!run) throw fail(404, "Reconciliation run was not found.");
      return run;
    });
  }

  function listRuns() {
    return transact("readonly", (store, done) => {
      const read = store.getAll();
      read.onsuccess = () => done(read.result
        .sort((left, right) => right.created_at.localeCompare(left.created_at))
        .map(({ id, created_at, kind, sources, counts }) => ({ id, created_at, kind, sources, counts })));
    });
  }

  function saveRun(run) {
    return transact("readwrite", (store, done) => {
      const read = store.get(run.id);
      read.onsuccess = () => {
        if (read.result) {
          done({ run: read.result, created: false });
          return;
        }
        store.add(run);
        done({ run, created: true });
      };
    });
  }

  function reconciliationEvent(invoices, now) {
    return {
      id: crypto.randomUUID(), invoice_id: null, created_at: now, actor: "System", action: "reconciled",
      note: "Compared " + invoices.length + " invoices across the three source files.",
    };
  }

  async function demoRun() {
    const response = await fetch("./assets/sample-run.json");
    if (!response.ok) throw new Error("The sample run could not load. Reload to try again.");
    const run = await response.json();
    run.created_at = new Date().toISOString();
    run.events = [reconciliationEvent(run.invoices, run.created_at)];
    return saveRun(run);
  }

  function startWorker() {
    worker = new Worker("./assets/demo-worker.mjs", { type: "module" });
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      clearTimeout(request.timer);
      pending.delete(data.id);
      if (data.error) request.reject(fail(422, data.error));
      else if (data.unavailable) request.reject(fail(503, "The matching engine could not load. Try the import again."));
      else request.resolve(data.result);
    };
    worker.onerror = stopWorker;
  }

  function stopWorker() {
    worker?.terminate();
    worker = null;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(fail(503, "The matching engine could not load. Try the import again."));
    }
    pending.clear();
  }

  async function importRun(form) {
    const files = sourceNames.map((name) => form.get(name));
    for (let index = 0; index < files.length; index++) {
      if (!(files[index] instanceof File)) throw fail(422, "Choose all three CSV files.");
      if (files[index].size > maxFileBytes) throw fail(413, sourceNames[index] + ".csv exceeds the 2 MB file limit.");
    }
    const buffers = await Promise.all(files.map((file) => file.arrayBuffer()));
    const sources = Object.fromEntries(sourceNames.map((name, index) => [name, files[index].name.slice(0, 120)]));
    if (!worker) startWorker();
    const id = ++requestId;
    const result = await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: setTimeout(stopWorker, 60000) });
      worker.postMessage({ id, buffers }, buffers);
    });
    const now = new Date().toISOString();
    const invoices = result.invoices.map((invoice) => ({
      ...invoice, status: invoice.issues.length ? "needs_review" : "matched",
    }));
    return saveRun({
      id: result.id, created_at: now, kind: "import", sources, counts: result.counts, invoices,
      events: [reconciliationEvent(invoices, now)],
    });
  }

  async function review(id, input) {
    const actor = input.actor.trim();
    const note = input.note.trim();
    if (!actor || actor.length > 80 || !note || note.length > 500 ||
        !["approved", "rejected"].includes(input.decision)) {
      throw fail(422, "Enter a decision, reviewer name, and review note.");
    }
    const outcome = await transact("readwrite", (store, done) => {
      const read = store.get(id);
      read.onsuccess = () => {
        const run = read.result;
        const invoice = run?.invoices.find(({ id: invoiceId }) => invoiceId === input.invoice_id);
        if (!invoice) return done({ error: 404, message: "Invoice was not found." });
        if (invoice.status !== "needs_review") {
          return done({ error: 409, message: "This invoice has already been matched or reviewed." });
        }
        invoice.status = input.decision;
        run.events.unshift({
          id: crypto.randomUUID(), invoice_id: invoice.id, invoice_number: invoice.number,
          created_at: new Date().toISOString(), action: input.decision, actor, note,
        });
        store.put(run);
        done({ run });
      };
    });
    if (outcome.error) throw fail(outcome.error, outcome.message);
    return outcome.run;
  }

  function csvField(value = "") {
    const text = /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
    return '"' + text.replaceAll('"', '""') + '"';
  }

  function setExport(link, run) {
    if (exportUrl) URL.revokeObjectURL(exportUrl);
    const rows = [["invoice_id", "invoice_number", "date", "vendor", "purchase_orders", "currency",
      "amount", "status", "findings", "reviewer", "reviewed_at", "review_note"]];
    const reviews = new Map(run.events.map((event) => [event.invoice_id, event]));
    for (const invoice of run.invoices) {
      const decision = reviews.get(invoice.id) || {};
      rows.push([invoice.id, invoice.number, invoice.date, invoice.vendor, invoice.po_numbers.join(", "),
        invoice.currency, invoice.amount, invoice.status, invoice.issues.join("; "),
        decision.actor, decision.created_at, decision.note]);
    }
    const csv = rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
    exportUrl = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.href = exportUrl;
    link.download = "matchtrail-results.csv";
  }

  window.matchTrailDemo = {
    setExport,
    request(path, { method = "GET", body } = {}) {
      if (path === "/api/runs") return method === "POST" ? importRun(body) : listRuns();
      if (path === "/api/runs/demo" && method === "POST") return demoRun();
      const match = /^\/api\/runs\/([a-f0-9]{64})(\/review)?$/.exec(path);
      if (!match) throw fail(404, "Reconciliation run was not found.");
      return match[2] ? review(match[1], JSON.parse(body)) : getRun(match[1]);
    },
  };
})();
