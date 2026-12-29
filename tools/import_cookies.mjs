#!/usr/bin/env node
// Log the crawler's own browser in to MediLib, then verify full-article access.
//
//   npm run login                       a browser window opens: log in there yourself
//   npm run login -- medilib_cookies.json [--keep-file]
//                                       or import a session exported from your own browser
//   npm run check-login                 only check the current session
//
// Accepts: Cookie-Editor / EditThisCookie JSON export (array of cookies),
// Playwright storageState JSON ({cookies:[...]}), or Netscape cookies.txt.
// The cookie file is a password-equivalent secret: it is deleted after a
// successful import unless --keep-file is given.
import fs from "node:fs/promises";
import readline from "node:readline/promises";
import { loadOptions } from "../lib/config.mjs";
import { BASE_URL, launchBrowser, openPage } from "../lib/medilib.mjs";

const { options, rest } = loadOptions(process.argv.slice(2), { allowUnknown: true });
const keepFile = rest.includes("--keep-file");
const file = rest.find((a) => !a.startsWith("--"));
const windowLogin = !file && !rest.includes("--check");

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

if (windowLogin) {
  const { context, page } = await launchBrowser({ profilePath: options.profile_dir, headless: false, browser: options.browser });
  await openPage(page, `${BASE_URL}/`, { timeoutMs: options.timeout_ms }).catch(() => {});
  console.log(
    "\nA browser window has opened on medilib.ir.\n" +
      "  1. Log in there with YOUR MediLib account (phone number, code, as usual).\n" +
      "  2. Check that you can open an UpToDate article.\n" +
      "  3. Come back here and press Enter (or just close the browser window).\n",
  );
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await Promise.race([rl.question("Press Enter when you are logged in… "), new Promise((r) => context.on("close", r))]);
  rl.close();
  await context.close().catch(() => {});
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
  if (file) console.log("Do not press \"log out\" in the browser you exported from: that would end this session too.");
} else {
  console.error(`FAILED: ${detail}`);
  console.error(
    file
      ? "Make sure you are logged in at medilib.ir in that browser and can open a full article, then export again."
      : "Not logged in. Run `npm run login` again and log in in the window that opens.",
  );
}
process.exit(ok ? 0 : 1);
