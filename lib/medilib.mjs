// Shared browser + storage helpers for the MediLib UpToDate crawlers.
import fs from "node:fs/promises";
import path from "node:path";

export const BASE_URL = "https://medilib.ir";
export const ROOT_URL = `${BASE_URL}/uptodate/`;
export const DEFAULT_PROFILE = path.resolve(".medilib-browser-profile");

export class AuthError extends Error {}
export class BlockedError extends Error {}
export class ChallengeError extends Error {}
export class NotFoundError extends Error {}
export class IncompleteError extends Error {}
/** The site did not answer at all (timeout, connection refused/dropped). */
export class NetworkError extends Error {}

const NETWORK_ERROR = /Timeout \d+ms exceeded|net::ERR_(CONNECTION|TIMED_OUT|NETWORK|ADDRESS|INTERNET|NAME_NOT_RESOLVED|EMPTY_RESPONSE|SSL)/i;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Which browser to drive. "auto": Playwright's own Chromium when installed,
 * otherwise the installed Google Chrome, otherwise Microsoft Edge. (Playwright's
 * browser download is not available from Iran, but Chrome/Edge work fine.)
 */
async function browserCandidates(playwright, browser) {
  if (browser === "chromium") return [{ name: "chromium" }];
  if (browser === "chrome" || browser === "msedge") return [{ name: browser, channel: browser }];
  const list = [];
  try {
    const bundled = playwright.chromium.executablePath();
    if (bundled && (await fs.stat(bundled).catch(() => null))) list.push({ name: "chromium" });
  } catch {
    /* not installed */
  }
  list.push({ name: "chrome", channel: "chrome" }, { name: "msedge", channel: "msedge" });
  return list;
}

/** Launch the browser with the persistent (logged-in) profile. */
export async function launchBrowser({ profilePath = DEFAULT_PROFILE, headless = true, blockThirdParty = false, browser = "auto" } = {}) {
  let playwright;
  try {
    playwright = await import("playwright");
  } catch (error) {
    throw new Error(`Playwright is not installed; run \`npm run setup\`. (${error.message})`);
  }
  let context;
  const problems = [];
  for (const candidate of await browserCandidates(playwright, browser)) {
    try {
      context = await playwright.chromium.launchPersistentContext(profilePath, {
        headless,
        channel: candidate.channel,
        locale: "fa-IR",
        timezoneId: "Asia/Tehran",
        viewport: { width: 1366, height: 900 },
        acceptDownloads: false,
      });
      break;
    } catch (error) {
      if (/ProcessSingleton|SingletonLock|profile.*in use/i.test(error.message)) {
        throw new Error(`The browser profile ${profilePath} is already in use: is another crawler or login running?`);
      }
      problems.push(`${candidate.name}: ${error.message.split("\n")[0]}`);
    }
  }
  if (!context) {
    throw new Error(
      `No usable browser. Install Google Chrome (or Microsoft Edge), or run \`npx playwright install chromium\` ` +
        `(needs a connection outside Iran).\n  ${problems.join("\n  ")}`,
    );
  }
  if (blockThirdParty) {
    // Optional bandwidth saver. Off by default: a page that loads like a normal
    // browser page is what the site expects.
    await context.route("**/*", (route) => {
      const request = route.request();
      const host = new URL(request.url()).hostname;
      const type = request.resourceType();
      if (!/(^|\.)medilib\.ir$/i.test(host)) return route.abort();
      if (["image", "font", "media", "stylesheet"].includes(type)) return route.abort();
      return route.continue();
    });
  }
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}

/**
 * Navigate and wait until the real page is shown: waits out the ArvanCloud
 * JavaScript check page, and classifies auth/block/not-found outcomes.
 * Returns { status, finalUrl }.
 */
export async function openPage(page, url, { timeoutMs = 60_000, challengeTimeoutMs = 45_000 } = {}) {
  let status = null;
  const onResponse = (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      status = response.status();
    }
  };
  page.on("response", onResponse);
  try {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    } catch (error) {
      if (NETWORK_ERROR.test(error.message)) throw new NetworkError(error.message.split("\n")[0]);
      throw error;
    }
    const deadline = Date.now() + challengeTimeoutMs;
    while (true) {
      const state = await page
        .evaluate(() => ({
          challenge:
            !!document.querySelector(".error-section--waiting") ||
            document.documentElement.innerHTML.includes("__arcsjs"),
          content: !!document.querySelector(".uptodate2, #print-area, pre, body > *"),
        }))
        .catch(() => ({ challenge: true, content: false })); // navigating mid-evaluate
      if (!state.challenge && state.content) break;
      if (Date.now() > deadline) throw new ChallengeError(`ArvanCloud check page did not clear for ${url}`);
      await page.waitForTimeout(1000);
      await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
    }
  } finally {
    page.off("response", onResponse);
  }

  const finalUrl = page.url();
  if (/\/(NoAccess|login)(?:[/?#]|$)/i.test(new URL(finalUrl).pathname)) {
    throw new AuthError(`Redirected to ${finalUrl}: the login session is missing or expired.`);
  }
  if (status === 404) throw new NotFoundError(`HTTP 404 for ${url}`);
  if (status === 403 || status === 429 || (status !== null && status >= 500)) {
    throw new BlockedError(`HTTP ${status} for ${url}`);
  }
  return { status, finalUrl };
}

/** True when the site answers at all (any HTTP status) within the timeout. */
export async function siteReachable(timeoutMs = 15_000) {
  try {
    await fetch(`${BASE_URL}/robots.txt`, { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/** Read robots.txt through the browser (plain HTTP only sees the check page). */
export async function verifyRobots(page, pathPrefixes) {
  await openPage(page, `${BASE_URL}/robots.txt`);
  const text = await page.evaluate(() => document.body?.innerText ?? "");
  if (/<html|Transferring to the website/i.test(text)) {
    throw new Error("robots.txt could not be read (got an HTML page instead of text).");
  }
  const rules = [];
  let applies = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const sep = line.indexOf(":");
    if (sep < 0) continue;
    const field = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (field === "user-agent") applies = value === "*";
    else if (applies && (field === "allow" || field === "disallow") && value) rules.push({ type: field, path: value });
  }
  for (const prefix of pathPrefixes) {
    const toRegex = (p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    const match = rules.filter((r) => toRegex(r.path).test(prefix)).sort((a, b) => b.path.length - a.path.length)[0];
    if (match?.type === "disallow") throw new Error(`robots.txt disallows ${prefix}`);
  }
  return rules;
}

export async function writeFileAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, filePath);
}

export async function writeJsonAtomic(filePath, value) {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Parse a medilib URL into a typed node key (directory / article / special). */
export function classifyUrl(urlString) {
  let url;
  try {
    url = new URL(urlString, BASE_URL);
  } catch {
    return null;
  }
  if (url.origin !== BASE_URL) return null;
  if (/^\/uptodate\/?$/i.test(url.pathname)) {
    return { key: "directory:root", type: "directory", id: null, url: ROOT_URL };
  }
  let m = url.pathname.match(/^\/uptodate\/(\d+)\/?$/i);
  if (m) return { key: `directory:${+m[1]}`, type: "directory", id: +m[1], url: `${BASE_URL}/uptodate/${+m[1]}` };
  m = url.pathname.match(/^\/uptodate\/show\/(\d+(?:,\d+)*)\/?$/i);
  if (m) {
    const id = m[1].includes(",") ? m[1] : +m[1];
    return { key: `article:${id}`, type: "article", id, url: `${BASE_URL}/uptodate/show/${m[1]}` };
  }
  m = url.pathname.match(/^\/uptodate\/show\/(table_of_contents_-1_\d+)\/?$/i);
  if (m) return { key: `special:${m[1]}`, type: "special_table_of_contents", id: m[1], url: `${BASE_URL}/uptodate/show/${m[1]}` };
  return null;
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(s % 60).padStart(2, "0")}s`;
}
