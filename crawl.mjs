#!/usr/bin/env node
// Capture crawler for MediLib UpToDate pages.
//
// It stores the *raw* main-content HTML of every page (gzip) plus the page's
// structured reference data, and logs every outcome to an append-only ledger.
// Turning raw HTML into structured JSON is a separate, offline step
// (parse_pages.py), so parser fixes never require re-crawling.
//
// What to crawl comes from crawler.config.jsonc (or command-line flags), so
// several people can each crawl their own part and merge the results later.
// Each page's graphics are fetched right after the page itself.
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { hasSelection, loadOptions } from "./lib/config.mjs";
import { keepAwake } from "./lib/keepawake.mjs";
import {
  AuthError, BlockedError, ChallengeError, IncompleteError, NetworkError,
  BASE_URL, classifyUrl, formatDuration, launchBrowser, openPage,
  siteReachable, sleep, verifyRobots, writeFileAtomic,
} from "./lib/medilib.mjs";
import { SiteMap, buildPlan } from "./lib/plan.mjs";
import { acquireLock, appendLedger, loadLedger } from "./lib/store.mjs";

let options;
try {
  ({ options } = loadOptions(process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (options.help) {
  printHelp();
  process.exit(0);
}
if (!hasSelection(options)) {
  console.error(
    "Nothing selected to crawl. Set sections / specialties / directories / articles in crawler.config.jsonc\n" +
      "(run `npm run setup` to create it), or pass e.g. --specialty \"Cardiovascular Medicine\". See `npm run crawl -- --help`.",
  );
  process.exit(2);
}

const dataDir = options.data_dir;
const rawDir = path.join(dataDir, "raw");
const historyDir = path.join(rawDir, "history");
const ledgerPath = path.join(dataDir, "ledger.jsonl");

let map;
let ledger;
let plan;
try {
  map = SiteMap.load(options.map_file);
  ledger = await loadLedger(ledgerPath);
  plan = buildPlan(map, options, ledger, { includeDone: Boolean(options.list_targets) });
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

if (options.list_targets) {
  const lines = plan.map((item) => {
    const done = ledger.ok.has(String(item.id)) ? "done" : "todo";
    return `${done}\t${item.section}\t${item.group}\t${item.id}\t${item.title}\n`;
  });
  const todo = plan.filter((p) => !ledger.ok.has(String(p.id))).length;
  lines.push(`${plan.length} pages selected, ${todo} still to capture (graphics come on top, about 3 per topic).\n`);
  // Let a large listing flush to a pipe before exiting.
  process.stdout.write(lines.join(""), () => process.exit(0));
  await new Promise(() => {});
}
if (plan.length === 0) {
  console.log("Nothing to do: every selected page is already captured. (See `npm run status`.)");
  process.exit(0);
}

let releaseLock;
try {
  releaseLock = acquireLock(dataDir, "crawl");
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
await fs.mkdir(historyDir, { recursive: true });

console.log(`Crawler: ${options.crawler_name}   data: ${dataDir}   config: ${options.config_path ?? "(none)"}`);
console.log(`Selected pages still to capture: ${plan.length} (+ their graphics); already captured in this data folder: ${ledger.ok.size}`);
console.log(`Starting at: ${plan[0].id} "${plan[0].title}" [${plan[0].group}]`);
console.log("Press Ctrl+C once to stop after the current page (twice to quit immediately).\n");
if (options.keep_awake) keepAwake();

const { context, page } = await launchBrowser({
  profilePath: options.profile_dir, headless: !options.headed, blockThirdParty: Boolean(options.block_assets),
  browser: options.browser,
}).catch((error) => {
  console.error(error.message);
  releaseLock();
  process.exit(2);
});
let stopRequested = false;
const requestStop = () => {
  if (stopRequested) {
    console.log("\nQuitting now. Progress up to the last finished page is saved.");
    releaseLock();
    process.exit(130);
  }
  console.log("\nStopping after the current page; progress is saved. (Ctrl+C again to quit now.)");
  stopRequested = true;
};
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);

/** Sleep that ends early when a stop is requested. */
async function pause(ms) {
  const end = Date.now() + ms;
  while (!stopRequested && Date.now() < end) await sleep(Math.min(1000, end - Date.now()));
}

let exitCode = 0;
let exitReason = "";
const stats = { captured: 0, graphics: 0, failed: 0, skipped: 0, started: Date.now() };
let lastItem = null;
try {
  await verifyRobots(page, ["/uptodate/show/", "/uptodate/"]);
  const queue = plan.map((item) => ({ ...item, parent: null }));
  const queued = new Set(queue.map((item) => String(item.id)));
  let consecutiveFailures = 0;
  let cooldowns = 0;
  let lastGroup = null;

  while (queue.length > 0 && !stopRequested) {
    if (options.limit && stats.captured >= options.limit) {
      exitReason = `reached the limit of ${options.limit} pages`;
      break;
    }
    const item = queue.shift();
    const id = String(item.id);
    if (ledger.ok.has(id) && !item.refresh) {
      stats.skipped += 1;
      continue;
    }
    if ((ledger.failures.get(id) ?? 0) >= options.max_attempts && !options.retry_failed) {
      stats.skipped += 1;
      continue;
    }
    if (item.group !== lastGroup && !item.parent) {
      console.log(`\n=== ${item.section} / ${item.group} ===`);
      lastGroup = item.group;
    }

    const started = Date.now();
    try {
      const capture = await capturePage(page, item);
      const record = await saveCapture(capture, item);
      ledger.ok.set(id, record);
      ledger.failures.delete(id);
      consecutiveFailures = 0;
      cooldowns = 0;
      stats.captured += 1;
      if (item.parent) stats.graphics += 1;
      else lastItem = item;

      // Graphics of this page come next, so each topic is complete before moving on.
      if (options.graphics) {
        const graphics = record.links.graphics.filter((g) => !queued.has(String(g)) && !ledger.ok.has(String(g)));
        for (const g of graphics.reverse()) {
          queued.add(String(g));
          queue.unshift({
            id: g, title: `graphic of ${id}`, url: `${BASE_URL}/uptodate/show/${g}`,
            section: item.section, group: item.group, parent: id,
          });
        }
      }
      const pending = queue.length;
      const rate = (Date.now() - stats.started) / Math.max(1, stats.captured);
      console.log(
        `${item.parent ? "  ↳" : "•"} ${id} [${record.kind}] ${record.title.slice(0, 70)} ` +
          `(${(record.bytes / 1024).toFixed(0)} KB, ${((Date.now() - started) / 1000).toFixed(1)} s) ` +
          `| done ${stats.captured}, queue ${pending}, ~${formatDuration(rate * pending)} left`,
      );
    } catch (error) {
      // A timeout while the site still answers is this page's problem (very slow or stuck),
      // not an outage: count it as a page failure so it cannot be retried forever.
      const outage = error instanceof NetworkError && !(await siteReachable());
      if (outage) {
        // No answer at all (Wi-Fi down, laptop woke up, VPN switched…): not this page's
        // fault. Wait until the site answers again, then retry the same page.
        console.error(`✗ ${id}: site not answering (${error.message})`);
        await appendLedger(ledgerPath, { id, url: item.url, status: "network", error: error.message, crawler: options.crawler_name, at: new Date().toISOString() });
        const back = await waitForSite();
        if (!back) {
          if (!stopRequested) {
            exitCode = 5;
            exitReason = `the site was unreachable for over ${options.max_outage_minutes} minutes`;
          }
          break;
        }
        queue.unshift(item);
        continue;
      }
      if (error instanceof AuthError) {
        // A login problem is not the page's fault: it does not count toward max_attempts.
        console.error(`✗ ${id}: ${error.message}`);
        await appendLedger(ledgerPath, { id, url: item.url, status: "auth", error: error.message, crawler: options.crawler_name, at: new Date().toISOString() });
        // One fresh check before stopping: a single odd redirect should not end a run.
        await pause(30_000);
        if (stopRequested || !(await checkLogin(page))) {
          if (!stopRequested) {
            exitCode = 3;
            exitReason = "the login session is no longer valid (expired, logged out, or the account is used elsewhere)";
          }
          break;
        }
        queue.unshift(item);
        continue;
      }
      stats.failed += 1;
      consecutiveFailures += 1;
      const failure = {
        id, url: item.url, section: item.section, parent: item.parent, error: error.message,
        error_type: error.constructor.name, crawler: options.crawler_name,
      };
      await appendLedger(ledgerPath, { ...failure, status: "error", at: new Date().toISOString() });
      ledger.failures.set(id, (ledger.failures.get(id) ?? 0) + 1);
      console.error(`✗ ${id}: ${error.message}`);

      if (error instanceof NetworkError) {
        if ((ledger.failures.get(id) ?? 0) < options.max_attempts) queue.push(item); // try again at the end
      } else if (error instanceof BlockedError || error instanceof ChallengeError) {
        const wait = Math.min(30 * 60_000, 60_000 * 2 ** (consecutiveFailures - 1));
        console.error(`  the site is refusing us: backing off ${formatDuration(wait)} (failures in a row: ${consecutiveFailures})`);
        await pause(wait);
        queue.unshift(item); // retry this page (it still counts toward max_attempts)
      }
      if (consecutiveFailures >= options.max_consecutive_failures) {
        if (cooldowns >= options.max_cooldowns) {
          exitCode = 4;
          exitReason = `${consecutiveFailures} failures in a row even after ${cooldowns} cool-down(s)`;
          break;
        }
        cooldowns += 1;
        console.error(
          `${consecutiveFailures} failures in a row: cooling down ${options.cooldown_minutes} min ` +
            `(cool-down ${cooldowns} of ${options.max_cooldowns}) to protect the account.`,
        );
        await pause(options.cooldown_minutes * 60_000);
        consecutiveFailures = options.max_consecutive_failures - 1; // one more failure → next cool-down
      }
    }
    if (queue.length > 0 && !stopRequested) {
      await pause(options.delay_ms + Math.floor(Math.random() * (options.delay_jitter_ms + 1)));
    }
    if (queue.length === 0) exitReason = "done";
  }
} catch (error) {
  exitCode = 1;
  exitReason = `unexpected error: ${error.stack ?? error.message}`;
} finally {
  await context.close().catch(() => {});
}

console.log(
  `\nCaptured ${stats.captured} pages (${stats.graphics} graphics), failed ${stats.failed}, ` +
    `skipped ${stats.skipped}, in ${formatDuration(Date.now() - stats.started)}.`,
);
if (lastItem) console.log(`Last finished page: ${lastItem.id} "${lastItem.title}" [${lastItem.group}]`);
if (stopRequested && !exitReason) exitReason = "stopped by you";
if (exitReason === "done") console.log("All selected pages are done. Next: npm run parse (or merge with your friends first).");
else if (exitReason) console.log(`Stopped because ${exitReason}.`);
const advice = {
  3: "Log in again in your browser, export the cookies, run `npm run login -- medilib_cookies.json`, then `npm run crawl`.",
  4: "Wait an hour or two (or switch network: no VPN), then run `npm run crawl` again. Consider a larger delay_ms.",
  5: "Check your internet connection (and turn a VPN off), then run `npm run crawl` again.",
};
if (exitReason !== "done") console.log(advice[exitCode] ?? "Run `npm run crawl` again any time: it continues where it stopped. `npm run status` shows progress.");
releaseLock();
process.exit(exitCode || (stopRequested ? 130 : 0));

// ---------------------------------------------------------------------------

async function capturePage(pageHandle, item) {
  const { status, finalUrl } = await openPage(pageHandle, item.url, { timeoutMs: options.timeout_ms });
  const data = await pageHandle.evaluate(async () => {
    const root = document.querySelector(".uptodate2");
    const q = (sel) => document.querySelector(sel);
    const text = (sel) => (q(sel)?.textContent ?? "").replace(/\s+/g, " ").trim();
    let kind = "unknown";
    if (q("#graphicVersion") || q(".graphic .figure")) kind = "graphic";
    else if (q("#topicContentCalculator")) kind = "calculator";
    else if (q("#drugTitle")) kind = "drug";
    else if (q("#topicText") && /^Patient education/i.test(text("#topicTitle"))) kind = "patient";
    else if (q("#topicText")) kind = "topic";

    // Images that are not inline (data:) are fetched with the logged-in session and
    // embedded, so the raw capture is self-contained (no second trip to the site).
    let imagesInlined = 0;
    let imagesMissing = 0;
    for (const img of root?.querySelectorAll(".graphic img, #topicText img, #topicContentCalculator img") ?? []) {
      const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
      if (!src || src.startsWith("data:")) continue;
      try {
        const response = await fetch(new URL(src, location.href), { credentials: "include" });
        const blob = await response.blob();
        if (!response.ok || !blob.type.startsWith("image/")) throw new Error(String(response.status));
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        img.setAttribute("data-original-src", src);
        img.setAttribute("src", dataUrl);
        imagesInlined += 1;
      } catch {
        imagesMissing += 1;
      }
    }

    let references = null;
    try {
      references = typeof topicReferences === "undefined" ? null : topicReferences; // eslint-disable-line no-undef
    } catch {
      references = null;
    }
    const links = [...(root?.querySelectorAll("a[href]") ?? [])].map((a) => ({ href: a.href, cls: a.className || "" }));
    return {
      kind,
      title: (root?.querySelector("h1")?.textContent ?? document.title).replace(/\s+/g, " ").trim(),
      document_title: document.title,
      version: text("#topicVersionRevision") || text("#graphicVersion") || null,
      body_text_length: (q("#topicText")?.innerText ?? q(".graphic")?.innerText ?? "").length,
      has_image: !!root?.querySelector(".graphic img[src^='data:']"),
      images_inlined: imagesInlined,
      images_missing: imagesMissing,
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
  const fetchedAt = new Date().toISOString();
  const payload = JSON.stringify({
    schema_version: 1,
    id,
    url: item.url,
    final_url: capture.final_url,
    http_status: capture.status,
    fetched_at: fetchedAt,
    crawler: options.crawler_name,
    kind: capture.kind,
    title: capture.title,
    document_title: capture.document_title,
    version: capture.version,
    parent: item.parent ?? null,
    images_inlined: capture.images_inlined,
    images_missing: capture.images_missing,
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
    section: item.section,
    group: item.group,
    parent: item.parent ?? null,
    crawler: options.crawler_name,
    sha256,
    bytes: gz.length,
    images_missing: capture.images_missing || undefined,
    changed: previous ? previous.sha256 !== sha256 : null,
    file: `raw/${id}.json.gz`,
    at: fetchedAt,
    links: linkIds,
  };
  await appendLedger(ledgerPath, record);
  return record;
}

async function waitForSite() {
  const started = Date.now();
  let wait = 60_000;
  while (!stopRequested && Date.now() - started < options.max_outage_minutes * 60_000) {
    console.error(`  waiting ${formatDuration(wait)} before checking the connection again (Ctrl+C to stop)`);
    await pause(wait);
    if (stopRequested) break;
    if (await siteReachable()) {
      console.error(`  the site answers again after ${formatDuration(Date.now() - started)}; resuming gently`);
      await pause(30_000);
      return !stopRequested;
    }
    wait = Math.min(wait * 2, 30 * 60_000);
  }
  return false;
}

async function checkLogin(pageHandle) {
  try {
    await openPage(pageHandle, `${BASE_URL}/uptodate/show/392`, { timeoutMs: options.timeout_ms });
    return true;
  } catch {
    return false;
  }
}

function printHelp() {
  console.log(`
MediLib UpToDate capture crawler (raw HTML + references → data/raw/<id>.json.gz)

Settings come from crawler.config.jsonc; these flags override them.

Select pages (a selection on the command line replaces the config's selection):
  --section S            all | clinical | whatsnew | patient | calculators | drugs | discovered (repeatable)
  --specialty NAME|ID    a clinical specialty (repeatable), e.g. "Cardiovascular Medicine" or 8
  --directory ID|PATH    every page under one map directory (repeatable), e.g. 683 or "Allergy and Immunology > Anaphylaxis"
  --article ID           one page (repeatable); also accepts "139914,139915"
  --all-specialty-topics with --specialty: also take topics that the map lists first under another specialty
  --from ID|TITLE|GROUP  start the selected plan at this page or specialty/directory
  --plan                 print the selected pages (done/todo) and exit

Run control:
  --limit N              stop after capturing N pages in this run (graphics count)
  --max-pages N          only plan the first N pages (graphics are added on top)
  --delay-ms N           pause between pages, ≥ 1000 (default 5000, plus up to 2000 random)
  --retry-failed         retry pages that already failed max_attempts times (default 3)
  --refresh-older-than-days N   re-capture pages captured more than N days ago
  --no-graphics          do not follow graphic links
  --data-dir DIR         default: data
  --name NAME            your crawler name (recorded with every page)
  --config FILE          default: crawler.config.jsonc
  --headed               show the browser window
  --browser B            auto | chrome | msedge | chromium (default auto)
  --no-keep-awake        allow the computer to sleep

Exit codes: 0 done · 2 bad settings · 3 login lost · 4 blocked (too many failures) · 5 no connection · 130 stopped.
Rerunning the same command always continues where it stopped.
`);
}
