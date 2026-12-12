#!/usr/bin/env node
// Import a MediLib login session exported from your own browser into the
// crawler's browser profile, then verify full-article access.
//
//   npm run login -- medilib_cookies.json [--keep-file]
//   npm run login                       (no file: only check the current session)
//
// Accepts: Cookie-Editor / EditThisCookie JSON export (array of cookies),
// Playwright storageState JSON ({cookies:[...]}), or Netscape cookies.txt.
// The cookie file is a password-equivalent secret: it is deleted after a
// successful import unless --keep-file is given.
import fs from "node:fs/promises";
import { loadOptions } from "../lib/config.mjs";
import { launchBrowser, openPage } from "../lib/medilib.mjs";

const { options, rest } = loadOptions(process.argv.slice(2), { allowUnknown: true });
const keepFile = rest.includes("--keep-file");
const file = rest.find((a) => !a.startsWith("--"));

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

let cookies = [];
if (file) {
  const raw = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "").trim();
  const sameSite = (v) => ({ no_restriction: "None", none: "None", lax: "Lax", strict: "Strict" })[String(v ?? "").toLowerCase()] ?? "Lax";
  cookies = parse(raw)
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
    // ArvanCloud check cookies are per-client and short-lived; let the browser earn its own.
    .filter((c) => !/^__arcs/i.test(c.name));
  if (cookies.length === 0) {
    console.error("No medilib.ir cookies found in the file. Export them while on a medilib.ir page.");
    process.exit(1);
  }
  if (!cookies.some((c) => c.name === "authToken")) {
    console.warn("Warning: no authToken cookie in the file; you may not be logged in in that browser.");
  }
  console.log(`Importing ${cookies.length} medilib.ir cookies: ${cookies.map((c) => c.name).join(", ")}`);
}

const { context, page } = await launchBrowser({ profilePath: options.profile_dir, headless: !options.headed, browser: options.browser });
let ok = false;
let detail = "";
try {
  if (cookies.length) await context.addCookies(cookies);
  await openPage(page, "https://medilib.ir/uptodate/show/392", { timeoutMs: options.timeout_ms });
  ok = (await page.locator("#topicTitle, #topicText").count()) > 0;
  detail = ok ? (await page.locator("#topicTitle").first().innerText().catch(() => "")).trim() : page.url();
} catch (error) {
  detail = error.message;
} finally {
  await context.close();
}

if (ok) {
  console.log(`SUCCESS: logged in, full article access verified ("${detail}").`);
  if (file && !keepFile) {
    await fs.rm(file, { force: true });
    console.log(`Deleted ${file} (it is a secret).`);
  }
  console.log("Do not press \"log out\" in the browser you exported from: that would end this session too.");
} else {
  console.error(`FAILED: ${detail}`);
  console.error(
    file
      ? "Make sure you are logged in at medilib.ir in that browser and can open a full article, then export again."
      : "No valid session. Export your cookies and run: npm run login -- medilib_cookies.json",
  );
}
process.exit(ok ? 0 : 1);
