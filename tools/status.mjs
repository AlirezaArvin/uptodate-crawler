#!/usr/bin/env node
// Progress of this crawler's selection:  npm run status  [--errors]
import path from "node:path";
import { hasSelection, loadOptions } from "../lib/config.mjs";
import { formatDuration } from "../lib/medilib.mjs";
import { SiteMap, applyParts, buildPlan } from "../lib/plan.mjs";
import { dirSize, loadLedger, localDay } from "../lib/store.mjs";

const { options, rest } = loadOptions(process.argv.slice(2), { allowUnknown: true });
const map = SiteMap.load(options.map_file);
const partLabels = options.part !== undefined ? applyParts(map, options) : null;
const ledger = await loadLedger(path.join(options.data_dir, "ledger.jsonl"));
const pad = (v, n) => String(v).padStart(n);

const records = [...ledger.ok.values()];
const graphics = records.filter((r) => r.kind === "graphic").length;
const raw = await dirSize(path.join(options.data_dir, "raw"));
console.log(`Crawler ${options.crawler_name} · data ${options.data_dir}`);
if (partLabels) console.log(`Part: ${partLabels.join(" + ")}`);
console.log(`Captured: ${records.length - graphics} pages + ${graphics} graphics · ${(raw.bytes / 1048576).toFixed(1)} MB raw`);
const byCrawler = new Map();
for (const r of records) byCrawler.set(r.crawler ?? "(unknown)", (byCrawler.get(r.crawler ?? "(unknown)") ?? 0) + 1);
const today = ledger.perDay.get(localDay()) ?? 0;
console.log(`Today (${localDay()}): ${today} page loads${options.daily_limit ? ` of the daily limit ${options.daily_limit}` : ""}`);
if (byCrawler.size > 1) console.log(`By crawler: ${[...byCrawler].map(([k, v]) => `${k} ${v}`).join(", ")}`);

if (hasSelection(options)) {
  const plan = buildPlan(map, { ...options, start_from: null, max_pages: null }, ledger, { includeDone: true });
  const groups = new Map();
  let next = null;
  for (const p of plan) {
    const g = groups.get(p.group) ?? { done: 0, failed: 0, total: 0 };
    g.total += 1;
    const id = String(p.id);
    if (ledger.ok.has(id)) g.done += 1;
    else if ((ledger.failures.get(id) ?? 0) >= options.max_attempts) g.failed += 1;
    else next ??= p;
    groups.set(p.group, g);
  }
  console.log("\n  done   total  failed  group");
  let done = 0;
  let failed = 0;
  for (const [name, g] of groups) {
    done += g.done;
    failed += g.failed;
    const mark = g.done + g.failed === g.total ? "✓" : g.done ? "…" : " ";
    console.log(`${mark} ${pad(g.done, 5)} ${pad(g.total, 6)} ${pad(g.failed || "", 6)}  ${name}`);
  }
  const left = plan.length - done - failed;
  console.log(`\nSelection: ${done} of ${plan.length} pages done (${((100 * done) / Math.max(1, plan.length)).toFixed(1)}%), ${failed} gave up, ${left} to go.`);
  if (next) console.log(`Next page: ${next.id} "${next.title}" [${next.group}]`);
  // Recent speed from the ledger timestamps of the last 200 captures.
  const recent = records.filter((r) => r.at).slice(-200);
  if (recent.length > 10) {
    const span = Date.parse(recent.at(-1).at) - Date.parse(recent[0].at);
    const perCapture = span / (recent.length - 1);
    const graphicsPerPage = graphics / Math.max(1, records.length - graphics);
    if (perCapture > 0 && perCapture < 120_000) {
      console.log(`Recent speed ${(perCapture / 1000).toFixed(1)} s/capture → about ${formatDuration(left * (1 + graphicsPerPage) * perCapture)} left`);
    }
  }
} else {
  console.log("\n(No selection configured in crawler.config.jsonc: showing captures only.)");
}

const missing = new Set();
for (const r of records) {
  if (r.kind === "graphic") continue;
  for (const g of r.links?.graphics ?? []) if (!ledger.ok.has(String(g))) missing.add(String(g));
}
if (missing.size) console.log(`Graphics still missing for captured pages: ${missing.size} (the next crawl fetches them first)`);
const last = records.at(-1);
if (last) console.log(`Last capture: ${last.id} "${last.title}" at ${last.at}`);
const errors = [...ledger.errors.values()];
if (errors.length) {
  const counts = new Map();
  for (const e of errors) counts.set(e.error_type ?? "Error", (counts.get(e.error_type ?? "Error") ?? 0) + 1);
  console.log(`Pages with errors (not yet captured): ${errors.length} — ${[...counts].map(([k, v]) => `${k} ${v}`).join(", ")}`);
  if (rest.includes("--errors")) for (const e of errors) console.log(`  ${e.id}  ${e.error_type}: ${e.error}`);
  else console.log("  (details: npm run status -- --errors; retry: npm run crawl -- --retry-failed)");
}
