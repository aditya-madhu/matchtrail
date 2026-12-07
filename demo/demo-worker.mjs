"use strict";

import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

const runtimeUrl = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
const sources = ["orders", "receipts", "invoices"];
let runtime;

async function initialize() {
  const response = await fetch("./matching.py");
  if (!response.ok) throw new Error("Matching module was not found.");
  const python = await loadPyodide({ indexURL: runtimeUrl });
  python.runPython(await response.text());
  python.runPython(`
import json
from pathlib import Path

def run_import():
    inputs = {kind: Path(f"{kind}.csv").read_bytes() for kind in SCHEMAS}
    try:
        invoices, counts = reconcile(inputs)
    except ValueError as error:
        return json.dumps({"error": str(error)})
    return json.dumps({"result": {"id": snapshot_id(inputs), "invoices": invoices, "counts": counts}})
`);
  return python;
}

self.onmessage = async ({ data: { id, buffers } }) => {
  try {
    runtime ||= initialize();
    const python = await runtime;
    try {
      sources.forEach((name, index) => python.FS.writeFile(name + ".csv", new Uint8Array(buffers[index])));
      self.postMessage({ id, ...JSON.parse(python.runPython("run_import()")) });
    } finally {
      for (const name of sources) {
        if (python.FS.analyzePath(name + ".csv").exists) python.FS.unlink(name + ".csv");
      }
    }
  } catch (error) {
    console.error("MatchTrail import worker failed.", error);
    runtime = undefined;
    self.postMessage({ id, unavailable: true });
  }
};
