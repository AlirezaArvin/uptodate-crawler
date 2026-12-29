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
  AuthError, BlockedError, ChallengeError, IncompleteError, NetworkError, StuckError, withTimeout, BROWSER_GONE,
  BASE_URL, classifyUrl, formatDuration, launchBrowser, openPage,
  siteReachable, sleep, verifyRobots, writeFileAtomic,
} from "./lib/medilib.mjs";
import { SiteMap, applyParts, buildPlan } from "./lib/plan.mjs";
import { LOAD_STATUSES, acquireLock, appendLedger as appendLedgerFile, loadLedger, localDay } from "./lib/store.mjs";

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
    "Which part? Give its number, e.g.  npm run crawl 3\n" +
      "(the numbered list of parts: npm run parts).",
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
  if (options.part !== undefined) options.part_labels = applyParts(map, options);
  ledger = await loadLedger(ledgerPath);
  // A capture is only "done" if its file is really there (a forced shutdown can leave a
  // ledger line without a usable file): otherwise it is captured again.
  let broken = 0;
  for (const [id, rec] of ledger.ok) {
    const st = await fs.stat(path.join(dataDir, rec.file ?? `raw/${id}.json.gz`)).catch(() => null);
    if (!st || st.size < 100) {
      ledger.ok.delete(id);
      broken += 1;
    }
  }
  if (broken) console.log(`${broken} captured pages have a missing or empty file: they will be captured again.`);
  // Leftover temporary files from an interrupted write.
  for (const name of await fs.readdir(rawDir).catch(() => [])) {
    if (name.endsWith(".tmp")) await fs.rm(path.join(rawDir, name), { force: true });
  }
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
// Graphics of already-captured pages that are still missing (a run stopped between a page
// and its graphics, or a graphic failed): they go first.
const pendingGraphics = [];
if (options.graphics) {
  const seen = new Set();
  for (const rec of ledger.ok.values()) {
    if (rec.kind === "graphic") continue;
    for (const g of rec.links?.graphics ?? []) {
      const gid = String(g);
      if (ledger.ok.has(gid) || seen.has(gid)) continue;
      if ((ledger.failures.get(gid) ?? 0) >= options.max_attempts && !options.retry_failed) continue;
      seen.add(gid);
      pendingGraphics.push({
        id: g, title: `graphic of ${rec.id}`, url: `${BASE_URL}/uptodate/show/${g}`,
        section: rec.section, group: rec.group, parent: rec.id,
      });
    }
  }
}
if (plan.length === 0 && pendingGraphics.length === 0) {
  console.log("Nothing to do: every selected page is already captured. (See `npm run status`.)");
  process.exit(0);
}

// Page loads per calendar day from this data folder, whatever the crawler name: every
// request counts (captured, failed, login problem, network error), so the limit is strict.
const usage = ledger.perDay;
const usedToday = () => usage.get(localDay()) ?? 0;
async function appendLedger(file, entry) {
  await appendLedgerFile(file, entry);
  if (LOAD_STATUSES.includes(entry.status)) usage.set(localDay(), usedToday() + 1);
}
// The command to run again (with the same part numbers).
const again = `npm run crawl${options.part !== undefined ? ` ${String(options.part).split(",").join(" ")}` : ""}`;
if (options.daily_limit && usedToday() >= options.daily_limit) {
  console.log(`Daily limit reached: ${usedToday()} of ${options.daily_limit} page loads already used today (${localDay()}).`);
  console.log(`Run \`${again}\` again tomorrow; it continues where it stopped.`);
  process.exit(6);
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
if (options.part_labels) console.log(`Part: ${options.part_labels.join(" + ")}`);
console.log(`Selected pages still to capture: ${plan.length} (+ their graphics); already captured in this data folder: ${ledger.ok.size}`);
if (pendingGraphics.length) console.log(`Missing graphics of already-captured pages, fetched first: ${pendingGraphics.length}`);
if (plan.length) console.log(`Starting at: ${plan[0].id} "${plan[0].title}" [${plan[0].group}]`);
if (options.daily_limit) console.log(`Daily limit: ${usedToday()} of ${options.daily_limit} page loads used today; this run stops at the limit.`);
console.log("Press Ctrl+C once to stop after the current page (twice to quit immediately).\n");
if (options.keep_awake) keepAwake();

const browserOptions = {
  profilePath: options.profile_dir, headless: !options.headed, blockThirdParty: Boolean(options.block_assets),
  browser: options.browser,
};
let { context, page } = await launchBrowser(browserOptions).catch((error) => {
  console.error(error.message);
  releaseLock();
  process.exit(2);
});
let browserRestarts = 0;
/** The browser crashed or was closed (sleep, low memory): start a new one. */
async function restartBrowser(reason) {
  browserRestarts += 1;
  console.error(`  the browser stopped (${reason.split("\n")[0]}): restarting it (${browserRestarts})`);
  await context.close().catch(() => {});
  await sleep(5000);
  ({ context, page } = await launchBrowser(browserOptions));
}
let stopRequested = false;
const requestStop = () => {
  if (stopRequested) {
    console.log("\nQuitting now. Progress up to the last finished page is saved.");
    releaseLock();
    context.close().catch(() => {}).finally(() => process.exit(130));
    setTimeout(() => process.exit(130), 3000).unref();
    return;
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
  // At start the laptop may just have woken up or have no internet yet: wait for it.
  let startAttempts = 0;
  while (true) {
    startAttempts += 1;
    try {
      await verifyRobots(page, ["/uptodate/show/", "/uptodate/"]);
      break;
    } catch (error) {
      if (!(error instanceof NetworkError || error instanceof ChallengeError || BROWSER_GONE.test(error.message))) throw error;
      console.error(`✗ cannot reach medilib.ir yet (${error.message.split("\n")[0]})`);
      if (error instanceof ChallengeError && startAttempts >= 5) {
        exitCode = 4;
        exitReason = "the ArvanCloud check page does not clear (is medilib.ir going through a VPN?)";
        break;
      }
      if (BROWSER_GONE.test(error.message)) await restartBrowser(error.message);
      if (!(await waitForSite())) {
        if (!stopRequested) {
          exitCode = 5;
          exitReason = `the site was unreachable for over ${options.max_outage_minutes} minutes`;
        }
        break;
      }
    }
  }
  if (exitCode || stopRequested) throw new Error("__stop__");
  const queue = [...pendingGraphics, ...plan.map((item) => ({ ...item, parent: null }))];
  const queued = new Set(queue.map((item) => String(item.id)));
  let consecutiveFailures = 0;
  let cooldowns = 0;
  let lastGroup = null;

  while (queue.length > 0 && !stopRequested) {
    if (options.limit && stats.captured >= options.limit) {
      exitReason = `reached the limit of ${options.limit} pages`;
      break;
    }
    if (options.daily_limit && usedToday() >= options.daily_limit) {
      exitCode = 6;
      exitReason = `the daily limit of ${options.daily_limit} page loads is reached for ${localDay()}`;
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
      // Watchdog: no single page may take longer than this, whatever hangs inside the browser.
      const limit = 2 * options.timeout_ms + 90_000;
      const capture = await withTimeout(capturePage(page, item), limit, () =>
        new StuckError(`page did not finish within ${Math.round(limit / 1000)} s`));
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
      if (stopRequested) {
        console.error(`  ${id} was interrupted by the stop: not counted as a failure`);
        break;
      }
      if (BROWSER_GONE.test(error.message)) {
        // Not the page's fault: restart the browser and retry the same page.
        if (browserRestarts >= 10) throw error;
        await restartBrowser(error.message);
        queue.unshift(item);
        continue;
      }
      if (error instanceof StuckError || error instanceof NetworkError) {
        // The tab may be frozen: replace it so the next page starts clean.
        await page.close().catch(() => {});
        try {
          page = await context.newPage();
        } catch (e) {
          await restartBrowser(e.message);
        }
      }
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
        // Stop at once: no retry and no further requests, so a restricted account is
        // never pushed further. The page stays in the plan for the next run.
        exitCode = 3;
        exitReason = `the site redirected ${id} to ${new URL(page.url()).pathname} (no access / login): ` +
          "the session was ended or the account is restricted";
        break;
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
  if (error.message !== "__stop__") {
    exitCode = 1;
    exitReason = `unexpected error: ${error.stack ?? error.message}`;
  }
} finally {
  await context.close().catch(() => {});
}

console.log(
  `\nCaptured ${stats.captured} pages (${stats.graphics} graphics), failed ${stats.failed}, ` +
    `skipped ${stats.skipped}, in ${formatDuration(Date.now() - stats.started)}.`,
);
if (lastItem) console.log(`Last finished page: ${lastItem.id} "${lastItem.title}" [${lastItem.group}]`);
if (stopRequested && !exitReason) exitReason = "stopped by you";
if (exitReason === "done") console.log("All pages of this part are done! Send your data folder to the coordinator (GUIDE.md, step 6).");
else if (exitReason) console.log(`Stopped because ${exitReason}.`);
const advice = {
  3: "Check in Chrome that you can open a full article. If you can, export the cookies again and run\n" +
    `\`npm run login medilib_cookies.json\`, then \`${again}\`. If it stops again right away, or you cannot open\n` +
    "an article, the account is restricted: stop and tell the coordinator.",
  4: `Wait a few hours (and turn the VPN off for medilib.ir), then run \`${again}\` again. If it repeats, tell the coordinator.`,
  6: `Run \`${again}\` again tomorrow: it continues where it stopped.`,
  5: `Check your internet connection (and turn the VPN off for medilib.ir), then run \`${again}\` again.`,
};
if (exitReason !== "done") console.log(advice[exitCode] ?? `Run \`${again}\` again any time: it continues where it stopped.`);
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
        const response = await fetch(new URL(src, location.href), { credentials: "include", signal: AbortSignal.timeout(20_000) });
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


function printHelp() {
  console.log(`
MediLib UpToDate capture crawler (raw HTML + references → data/raw/<id>.json.gz)

Settings come from crawler.config.jsonc; these flags override them.

Select pages (a selection on the command line replaces the config's selection):
  --part N               a numbered part (npm run parts), e.g. --part 3 or --part 10,12,16;
                         also just numbers: npm run crawl 3   /   npm run crawl 10 12 16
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
  --delay-ms N           pause between pages, ≥ 30000 (default 60000, plus up to 30000 random)
  --daily-limit N        page loads per day from this folder (1-500, default 500)
  --retry-failed         retry pages that already failed max_attempts times (default 3)
  --refresh-older-than-days N   re-capture pages captured more than N days ago
  --no-graphics          do not follow graphic links
  --data-dir DIR         default: data
  --name NAME            your crawler name (recorded with every page)
  --config FILE          default: crawler.config.jsonc
  --headed               show the browser window
  --browser B            auto | chrome | msedge | chromium (default auto)
  --no-keep-awake        allow the computer to sleep

Exit codes: 0 done · 2 bad settings · 3 no access / login lost · 4 blocked (too many failures) · 5 no connection ·
            6 daily limit reached · 130 stopped.
Rerunning the same command always continues where it stopped.
`);
}
