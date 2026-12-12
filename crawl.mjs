#!/usr/bin/env node
// Capture crawler for MediLib UpToDate pages.
//
// It stores the *raw* main-content HTML of every page (gzip) plus the page's
// structured reference data, and logs every outcome to an append-only ledger.
// Turning raw HTML into structured JSON is a separate, offline step
// (parse_pages.py), so parser fixes never require re-crawling.
//
// Order: scopes in sequence (clinical topics by specialty, What's new, patient
// education, calculators, drug monographs), and each page's graphics are
// fetched right after the page itself.
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import {
  AuthError, BlockedError, ChallengeError, IncompleteError, NetworkError, NotFoundError,
  BASE_URL, DEFAULT_PROFILE, classifyUrl, formatDuration, launchBrowser, openPage,
  siteReachable, sleep, verifyRobots, writeFileAtomic,
} from "./lib/medilib.mjs";

const SCOPE_ORDER = ["clinical", "whatsnew", "patient", "calculators", "drugs"];
const RESERVED_ROOTS = {
  drugs: "Drug Information",
  patient: "Patient Education",
  calculators: "Calculators",
  whatsnew: "What's New",
};
const NON_SPECIALTY_ROOTS = new Set([
  "Drug Information", "Patient Education", "Calculators", "What's New",
  "Practice Changing Updates", "Authors and Editors",
]);

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}

const dataDir = path.resolve(options.dataDir);
const rawDir = path.join(dataDir, "raw");
const historyDir = path.join(rawDir, "history");
const ledgerPath = path.join(dataDir, "ledger.jsonl");
await fs.mkdir(historyDir, { recursive: true });

const graph = JSON.parse(await fs.readFile(options.graphPath, "utf8"));
const ledger = await loadLedger(ledgerPath);
const plan = buildPlan(graph, options, ledger);
if (plan.length === 0) {
  console.log("Nothing to do: every selected page is already captured.");
  process.exit(0);
}

if (options.listTargets) {
  for (const item of plan) console.log(`${item.scope}\t${item.group}\t${item.id}\t${item.title}`);
  console.log(`${plan.length} pages planned (graphics are discovered during the crawl).`);
  process.exit(0);
}

console.log(`Data directory: ${dataDir}`);
console.log(`Planned pages (before graphics): ${plan.length}; already captured: ${ledger.ok.size}`);

const { context, page } = await launchBrowser({
  profilePath: options.profilePath, headless: !options.headed, blockThirdParty: Boolean(options.blockAssets),
});
let stopRequested = false;
const requestStop = () => {
  if (!stopRequested) console.log("\nStopping after the current page; progress is saved.");
  stopRequested = true;
};
process.once("SIGINT", requestStop);
process.once("SIGTERM", requestStop);

let exitCode = 0;
const stats = { captured: 0, graphics: 0, failed: 0, skipped: 0, started: Date.now() };
try {
  await verifyRobots(page, ["/uptodate/show/", "/uptodate/"]);
  const queue = plan.map((item) => ({ ...item, kind_hint: null, parent: null }));
  const queued = new Set(queue.map((item) => String(item.id)));
  let consecutiveFailures = 0;
  let lastGroup = null;

  while (queue.length > 0 && !stopRequested) {
    if (options.limit !== undefined && stats.captured >= options.limit) {
      console.log(`Reached --limit ${options.limit}.`);
      break;
    }
    const item = queue.shift();
    const id = String(item.id);
    if (ledger.ok.has(id) && !item.refresh) {
      stats.skipped += 1;
      continue;
    }
    if ((ledger.failures.get(id) ?? 0) >= options.maxAttempts && !options.retryFailed) {
      stats.skipped += 1;
      continue;
    }
    if (item.group !== lastGroup && !item.parent) {
      console.log(`\n=== ${item.scope} / ${item.group} ===`);
      lastGroup = item.group;
    }

    const started = Date.now();
    try {
      const capture = await capturePage(page, item);
      const record = await saveCapture(capture, item);
      ledger.ok.set(id, record);
      ledger.failures.delete(id);
      consecutiveFailures = 0;
      stats.captured += 1;
      if (item.parent) stats.graphics += 1;

      // Graphics of this page come next, so each topic is complete before moving on.
      if (!options.noGraphics) {
        const graphics = record.links.graphics.filter((g) => !queued.has(String(g)) && !ledger.ok.has(String(g)));
        for (const g of graphics.reverse()) {
          queued.add(String(g));
          queue.unshift({
            id: g, title: `graphic of ${id}`, url: `${BASE_URL}/uptodate/show/${g}`,
            scope: item.scope, group: item.group, parent: id,
          });
        }
      }
      const pending = queue.length;
      const elapsed = Date.now() - stats.started;
      const rate = elapsed / Math.max(1, stats.captured);
      console.log(
        `${item.parent ? "  ↳" : "•"} ${id} [${record.kind}] ${record.title.slice(0, 70)} ` +
          `(${(record.bytes / 1024).toFixed(0)} KB, ${((Date.now() - started) / 1000).toFixed(1)} s) ` +
          `| done ${stats.captured}, queue ${pending}, ~${formatDuration(rate * pending)} left`,
      );
    } catch (error) {
      if (error instanceof NetworkError) {
        // The site is not answering at all: not this page's fault. Wait until it
        // answers again (growing pauses), retry the same page, give up after --max-outage-minutes.
        console.error(`✗ ${id}: site not answering (${error.message})`);
        await appendLedger({ id, url: item.url, status: "network", error: error.message, at: new Date().toISOString() });
        const waitedOut = await waitForSite();
        if (!waitedOut) {
          console.error(`Site unreachable for over ${options.maxOutageMinutes} minutes: stopping.`);
          exitCode = 5;
          break;
        }
        queue.unshift(item);
        continue;
      }
      stats.failed += 1;
      consecutiveFailures += 1;
      const failure = { id, url: item.url, scope: item.scope, parent: item.parent, error: error.message, error_type: error.constructor.name };
      await appendLedger({ ...failure, status: "error", at: new Date().toISOString() });
      ledger.failures.set(id, (ledger.failures.get(id) ?? 0) + 1);
      console.error(`✗ ${id}: ${error.message}`);

      if (error instanceof AuthError) {
        // One fresh check before stopping: a single odd redirect should not end a run.
        await sleep(30_000);
        const stillLoggedIn = await checkLogin(page);
        if (!stillLoggedIn) {
          console.error("Login session lost. Re-import cookies (tools/import_cookies.mjs) and rerun.");
          exitCode = 3;
          break;
        }
        queue.unshift(item);
      } else if (error instanceof BlockedError || error instanceof ChallengeError) {
        const wait = Math.min(30 * 60_000, 60_000 * 2 ** (consecutiveFailures - 1));
        console.error(`  backing off ${formatDuration(wait)} (consecutive failures: ${consecutiveFailures})`);
        await sleep(wait);
      }
      if (consecutiveFailures >= options.maxConsecutiveFailures) {
        console.error(`${consecutiveFailures} failures in a row: stopping to protect the account.`);
        exitCode = 4;
        break;
      }
    }
    if (queue.length > 0 && !stopRequested) await sleep(options.delayMs);
  }
} finally {
  await context.close().catch(() => {});
}
console.log(
  `\nCaptured ${stats.captured} pages (${stats.graphics} graphics), failed ${stats.failed}, ` +
    `skipped ${stats.skipped}, in ${formatDuration(Date.now() - stats.started)}.`,
);
process.exit(exitCode || (stopRequested ? 130 : 0));

// ---------------------------------------------------------------------------

async function capturePage(pageHandle, item) {
  const { status, finalUrl } = await openPage(pageHandle, item.url, { timeoutMs: options.timeoutMs });
  const data = await pageHandle.evaluate(() => {
    const root = document.querySelector(".uptodate2");
    const q = (sel) => document.querySelector(sel);
    const text = (sel) => (q(sel)?.textContent ?? "").replace(/\s+/g, " ").trim();
    let kind = "unknown";
    if (q("#graphicVersion") || q(".graphic .figure")) kind = "graphic";
    else if (q("#topicContentCalculator")) kind = "calculator";
    else if (q("#drugTitle")) kind = "drug";
    else if (q("#topicText") && /^Patient education/i.test(text("#topicTitle"))) kind = "patient";
    else if (q("#topicText")) kind = "topic";
    let references = null;
    try {
      references = typeof topicReferences === "undefined" ? null : topicReferences; // eslint-disable-line no-undef
    } catch {
      references = null;
    }
    const links = [...(root?.querySelectorAll("a[href]") ?? [])].map((a) => ({
      href: a.href,
      cls: a.className || "",
    }));
    return {
      kind,
      title: (root?.querySelector("h1")?.textContent ?? document.title).replace(/\s+/g, " ").trim(),
      document_title: document.title,
      version: text("#topicVersionRevision") || text("#graphicVersion") || null,
      body_text_length: (q("#topicText")?.innerText ?? q(".graphic")?.innerText ?? "").length,
      has_image: !!root?.querySelector(".graphic img[src^='data:']"),
      html: root?.outerHTML ?? null,
      references,
      links,
    };
  });

  if (!data.html) throw new IncompleteError(`No .uptodate2 content container at ${finalUrl}`);
  if (data.kind === "unknown") throw new IncompleteError(`Unrecognised page layout at ${finalUrl}`);
  if (data.kind === "graphic" && data.body_text_length < 5 && !data.has_image) {
    throw new IncompleteError("Graphic page has neither text nor image");
  }
  if (["topic", "drug", "patient"].includes(data.kind) && data.body_text_length < 150) {
    throw new IncompleteError(`Body text too short (${data.body_text_length} chars)`);
  }
  return { ...data, status, final_url: finalUrl };
}

async function saveCapture(capture, item) {
  const id = String(item.id);
  const payload = JSON.stringify({
    schema_version: 1,
    id,
    url: item.url,
    final_url: capture.final_url,
    http_status: capture.status,
    fetched_at: new Date().toISOString(),
    kind: capture.kind,
    title: capture.title,
    document_title: capture.document_title,
    version: capture.version,
    references: capture.references,
    html: capture.html,
  });
  const sha256 = crypto.createHash("sha256").update(capture.html).digest("hex");
  const file = path.join(rawDir, `${id}.json.gz`);
  const previous = ledger.ok.get(id);
  if (previous && previous.sha256 !== sha256) {
    // Keep the old version: content changed since the last capture.
    const stamp = previous.at.replace(/[:.]/g, "-");
    await fs.rename(file, path.join(historyDir, `${id}@${stamp}.json.gz`)).catch(() => {});
  }
  const gz = zlib.gzipSync(payload, { level: 9 });
  await writeFileAtomic(file, gz);

  const linkIds = { graphics: [], topics: [], drugs: [], other: [] };
  for (const link of capture.links) {
    const target = classifyUrl(link.href);
    if (!target || target.type !== "article" || String(target.id) === id) continue;
    const bucket = /\bgraphic\b/.test(link.cls) ? "graphics"
      : /\bdrug\b/.test(link.cls) ? "drugs"
      : /\bmedical\b/.test(link.cls) ? "topics" : "other";
    linkIds[bucket].push(target.id);
  }
  for (const key of Object.keys(linkIds)) linkIds[key] = [...new Set(linkIds[key])];

  const record = {
    status: "ok",
    id,
    kind: capture.kind,
    title: capture.title,
    version: capture.version,
    scope: item.scope,
    group: item.group,
    parent: item.parent ?? null,
    sha256,
    bytes: gz.length,
    changed: previous ? previous.sha256 !== sha256 : null,
    file: path.relative(dataDir, file).split(path.sep).join("/"),
    at: new Date().toISOString(),
    links: linkIds,
  };
  await appendLedger(record);
  return record;
}

async function waitForSite() {
  const started = Date.now();
  let pause = 5 * 60_000;
  while (!stopRequested && Date.now() - started < options.maxOutageMinutes * 60_000) {
    console.error(`  pausing ${formatDuration(pause)} before checking the site again`);
    await sleep(pause);
    if (await siteReachable()) {
      console.error(`  site answers again after ${formatDuration(Date.now() - started)}; resuming slowly`);
      await sleep(60_000);
      return true;
    }
    pause = Math.min(pause * 2, 60 * 60_000);
  }
  return false;
}

async function checkLogin(pageHandle) {
  try {
    await openPage(pageHandle, `${BASE_URL}/uptodate/show/392`, { timeoutMs: options.timeoutMs });
    return true;
  } catch {
    return false;
  }
}

async function appendLedger(entry) {
  await fs.appendFile(ledgerPath, `${JSON.stringify(entry)}\n`);
}

async function loadLedger(file) {
  const ok = new Map();
  const failures = new Map();
  try {
    const lines = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a torn last line after a crash
      }
      if (entry.status === "ok") {
        ok.set(String(entry.id), entry);
        failures.delete(String(entry.id));
      } else if (entry.status === "error") {
        failures.set(String(entry.id), (failures.get(String(entry.id)) ?? 0) + 1);
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { ok, failures };
}

function buildPlan(graphValue, runOptions, ledgerValue) {
  const nodes = new Map(graphValue.nodes.map((n) => [n.key, n]));
  const children = new Map();
  for (const edge of [...graphValue.edges].sort((a, b) => a.positions[0] - b.positions[0])) {
    if (!children.has(edge.from)) children.set(edge.from, []);
    children.get(edge.from).push(edge.to);
  }
  const rootChildren = children.get("directory:root") ?? [];
  const rootByTitle = new Map(rootChildren.map((k) => [nodes.get(k)?.title, k]));

  const walk = (startKey, skipDirs = new Set()) => {
    const articles = [];
    const dirs = new Set();
    const queue = [startKey];
    while (queue.length) {
      const key = queue.shift();
      if (dirs.has(key) || (key !== startKey && skipDirs.has(key))) continue;
      dirs.add(key);
      for (const child of children.get(key) ?? []) {
        if (child.startsWith("article:")) articles.push(child);
        else if (child.startsWith("directory:")) queue.push(child);
      }
    }
    return { articles: [...new Set(articles)], dirs };
  };

  // Directories and articles that belong to the non-clinical sections.
  const reservedDirs = new Set();
  const reservedArticles = new Map();
  for (const [scope, title] of Object.entries(RESERVED_ROOTS)) {
    const key = rootByTitle.get(title);
    if (!key) continue;
    const { articles, dirs } = walk(key);
    dirs.forEach((d) => reservedDirs.add(d));
    for (const a of articles) if (!reservedArticles.has(a) || scope === "patient") reservedArticles.set(a, scope);
  }
  const pcu = rootByTitle.get("Practice Changing Updates");
  if (pcu?.startsWith("article:")) reservedArticles.set(pcu, "whatsnew");

  const item = (key, scope, group) => {
    const n = nodes.get(key);
    return { id: n.id, title: n.title, url: n.url, scope, group };
  };
  const plan = [];
  const planned = new Set();
  const add = (key, scope, group) => {
    if (planned.has(key)) return;
    planned.add(key);
    plan.push({ key, ...item(key, scope, group) });
  };

  if (runOptions.articleIds.length) {
    for (const id of runOptions.articleIds) {
      const key = `article:${id}`;
      if (nodes.has(key)) add(key, "selected", "selected");
      else plan.push({ key, id, title: `article ${id}`, url: `${BASE_URL}/uptodate/show/${id}`, scope: "selected", group: "selected" });
    }
  } else if (runOptions.directoryId !== undefined) {
    const key = `directory:${runOptions.directoryId}`;
    if (!nodes.has(key)) throw new Error(`Directory ${runOptions.directoryId} is not in the map.`);
    const skip = reservedDirs.has(key) ? new Set() : reservedDirs;
    for (const a of walk(key, skip).articles) add(a, "directory", nodes.get(key).title);
  } else {
    const scopes = runOptions.scope === "all" ? SCOPE_ORDER : [runOptions.scope];
    for (const scope of scopes) {
      if (scope === "clinical") {
        for (const specialtyKey of rootChildren) {
          const title = nodes.get(specialtyKey)?.title;
          if (!specialtyKey.startsWith("directory:") || NON_SPECIALTY_ROOTS.has(title)) continue;
          if (runOptions.specialty && !matchesSpecialty(runOptions.specialty, specialtyKey, title)) continue;
          for (const a of walk(specialtyKey, reservedDirs).articles) {
            if (!reservedArticles.has(a)) add(a, "clinical", title);
          }
        }
      } else if (scope === "discovered") {
        const known = new Set(graphValue.nodes.filter((n) => n.type === "article").map((n) => String(n.id)));
        const graphicIds = new Set([...ledgerValue.ok.values()].flatMap((r) => r.links?.graphics ?? []).map(String));
        for (const record of ledgerValue.ok.values()) {
          for (const id of [...(record.links?.topics ?? []), ...(record.links?.drugs ?? []), ...(record.links?.other ?? [])]) {
            const s = String(id);
            if (!known.has(s) && !graphicIds.has(s)) {
              plan.push({ key: `article:${s}`, id, title: `discovered from ${record.id}`, url: `${BASE_URL}/uptodate/show/${s}`, scope, group: "discovered" });
              known.add(s);
            }
          }
        }
      } else {
        for (const [a, s] of reservedArticles) {
          if (s !== scope) continue;
          if (scope === "drugs" && /^Patient education/i.test(nodes.get(a)?.title ?? "")) continue;
          add(a, scope, RESERVED_ROOTS[scope] ?? scope);
        }
      }
    }
  }

  let result = plan.map(({ key, ...rest }) => rest);
  if (runOptions.refreshOlderThanDays !== undefined) {
    const cutoff = Date.now() - runOptions.refreshOlderThanDays * 86_400_000;
    result = result.map((p) => {
      const rec = ledgerValue.ok.get(String(p.id));
      return rec && Date.parse(rec.at) < cutoff ? { ...p, refresh: true } : p;
    });
  }
  if (!runOptions.listTargets) {
    result = result.filter((p) => p.refresh || !ledgerValue.ok.has(String(p.id)));
  }
  if (runOptions.maxPages !== undefined) result = result.slice(0, runOptions.maxPages);
  return result;
}

function matchesSpecialty(wanted, key, title) {
  return wanted.split(",").some((w) => {
    const s = w.trim().toLowerCase();
    return s === key.replace("directory:", "") || title.toLowerCase().includes(s);
  });
}

function parseArgs(args) {
  const result = {
    articleIds: [],
    dataDir: "data",
    delayMs: 5000,
    maxOutageMinutes: 240,
    graphPath: path.resolve("uptodate_directory_graph.json"),
    maxAttempts: 3,
    maxConsecutiveFailures: 5,
    profilePath: DEFAULT_PROFILE,
    scope: "clinical",
    timeoutMs: 60_000,
  };
  const value = (i) => {
    if (args[i + 1] === undefined || args[i + 1].startsWith("--")) throw new Error(`${args[i]} needs a value`);
    return args[i + 1];
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--help" || a === "-h") result.help = true;
    else if (a === "--scope") result.scope = value(i++);
    else if (a === "--specialty") result.specialty = value(i++);
    else if (a === "--directory-id") result.directoryId = Number(value(i++));
    else if (a === "--article-id") result.articleIds.push(value(i++));
    else if (a === "--max-pages") result.maxPages = Number(value(i++));
    else if (a === "--limit") result.limit = Number(value(i++));
    else if (a === "--delay-ms") result.delayMs = Number(value(i++));
    else if (a === "--timeout-ms") result.timeoutMs = Number(value(i++));
    else if (a === "--data-dir") result.dataDir = value(i++);
    else if (a === "--graph") result.graphPath = path.resolve(value(i++));
    else if (a === "--profile-dir") result.profilePath = path.resolve(value(i++));
    else if (a === "--max-attempts") result.maxAttempts = Number(value(i++));
    else if (a === "--max-consecutive-failures") result.maxConsecutiveFailures = Number(value(i++));
    else if (a === "--refresh-older-than-days") result.refreshOlderThanDays = Number(value(i++));
    else if (a === "--retry-failed") result.retryFailed = true;
    else if (a === "--max-outage-minutes") result.maxOutageMinutes = Number(value(i++));
    else if (a === "--block-assets") result.blockAssets = true;
    else if (a === "--no-graphics") result.noGraphics = true;
    else if (a === "--list-targets") result.listTargets = true;
    else if (a === "--headed") result.headed = true;
    else throw new Error(`Unknown argument: ${a} (see --help)`);
  }
  if (![...SCOPE_ORDER, "all", "discovered"].includes(result.scope)) throw new Error(`Unknown --scope ${result.scope}`);
  if (!Number.isInteger(result.delayMs) || result.delayMs < 1000) throw new Error("--delay-ms must be ≥ 1000");
  for (const k of ["maxPages", "limit", "directoryId"]) {
    if (result[k] !== undefined && (!Number.isInteger(result[k]) || result[k] < 1)) throw new Error(`--${k} must be a positive integer`);
  }
  return result;
}

function printHelp() {
  console.log(`
MediLib UpToDate capture crawler (raw HTML + references → data/raw/<id>.json.gz)

Select pages (default: --scope clinical):
  --scope S              clinical | whatsnew | patient | calculators | drugs | all | discovered
  --specialty NAMES      with clinical: comma-separated specialty names or directory ids
  --directory-id ID      every article under one map directory
  --article-id ID        one page (repeatable); also accepts "139914,139915"

Run control:
  --limit N              stop after capturing N pages in this run (graphics count)
  --max-pages N          only plan the first N pages (graphics are added on top)
  --delay-ms N           pause between pages, ≥ 1000 (default 5000)
  --max-outage-minutes N stop if the site stays unreachable this long (default 240)
  --block-assets         skip images/fonts/CSS/analytics (faster, but less like a normal browser)
  --no-graphics          do not follow graphic links
  --refresh-older-than-days N   re-capture pages captured more than N days ago
  --retry-failed         retry pages that already failed --max-attempts times (default 3)
  --list-targets         print the plan and exit
  --data-dir DIR         default: data
  --headed               show the browser (needs a display)

Exit codes: 0 done · 3 login lost · 4 too many failures in a row · 5 site unreachable too long · 130 stopped.
`);
}
