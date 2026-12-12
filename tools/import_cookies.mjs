#!/usr/bin/env node
// Import a MediLib login session exported from your own browser into the
// crawler's persistent profile, then verify full-article access.
//
//   node tools/import_cookies.mjs cookies.json [--keep-file]
//
// Accepts: Cookie-Editor / EditThisCookie JSON export (array of cookies),
// Playwright storageState JSON ({cookies:[...]}), or Netscape cookies.txt.
// The cookie file is a password-equivalent secret: it is deleted after a
// successful import unless --keep-file is given.
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) throw new Error("Usage: node tools/import_cookies.mjs cookies.json [--keep-file]");
const profile = path.resolve(".medilib-browser-profile");
const raw = (await fs.readFile(file, "utf8")).trim();

function parse(text) {
  if (text.startsWith("[") || text.startsWith("{")) {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : data.cookies ?? [];
  }
  return text.split(/\r?\n/).filter((l) => l && !l.startsWith("# ") && l.split("\t").length >= 7)
    .map((l) => {
      const [domain, , cpath, secure, expires, name, value] = l.replace(/^#HttpOnly_/, "").split("\t");
      return { domain, path: cpath, secure: secure === "TRUE", expirationDate: Number(expires), name, value, httpOnly: l.startsWith("#HttpOnly_") };
    });
}

const sameSite = (v) => ({ no_restriction: "None", none: "None", lax: "Lax", strict: "Strict" })[String(v ?? "").toLowerCase()] ?? "Lax";
const cookies = parse(raw)
  .filter((c) => /medilib\.ir$/i.test(String(c.domain ?? "").replace(/^\./, "")))
  .map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || "/",
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: sameSite(c.sameSite),
    expires: Number(c.expirationDate ?? c.expires) > 0 ? Math.floor(Number(c.expirationDate ?? c.expires)) : -1,
  }))
  // ArvanCloud challenge cookies are per-client and short-lived; let the browser earn its own.
  .filter((c) => !/^__arcs/i.test(c.name));

if (cookies.length === 0) throw new Error("No medilib.ir cookies found in the file.");
console.log(`Importing ${cookies.length} medilib.ir cookies: ${cookies.map((c) => c.name).join(", ")}`);

const context = await chromium.launchPersistentContext(profile, { headless: true, locale: "fa-IR", timezoneId: "Asia/Tehran" });
await context.addCookies(cookies);
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://medilib.ir/uptodate/show/392", { waitUntil: "domcontentloaded", timeout: 60000 });
let ok = false;
for (let i = 0; i < 20 && !ok; i++) {
  if (/NoAccess|\/login/i.test(page.url())) break;
  ok = (await page.locator("#topicTitle, #topicText").count()) > 0;
  if (!ok) await page.waitForTimeout(1000);
}
const title = ok ? (await page.locator("#topicTitle").first().innerText().catch(() => "")) : "";
console.log(ok ? `SUCCESS: full article access verified ("${title.trim()}").` : `FAILED: ended at ${page.url()}`);
await context.close();
if (ok && !args.includes("--keep-file")) {
  await fs.rm(file, { force: true });
  console.log(`Deleted ${file} (secret).`);
}
process.exit(ok ? 0 : 1);
