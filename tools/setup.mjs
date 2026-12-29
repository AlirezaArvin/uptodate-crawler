#!/usr/bin/env node
// One-time setup on macOS, Windows or Linux:
//   npm run setup          for crawling (Node packages, browser check, your name)
//   npm run setup-parser   also Python + parser packages (only the coordinator needs this)
//   1. npm install (Playwright)          3. Python venv + parser packages
//   2. Chromium for Playwright           4. crawler.config.jsonc from the example
// Uses only Node built-ins, so it works before `npm install`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_EXAMPLE, CONFIG_FILE } from "../lib/config.mjs";

const win = process.platform === "win32";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

function run(cmd, args, label, { optional = false } = {}) {
  console.log(`\n→ ${label}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: win });
  if (r.status !== 0) {
    console.error(`✗ ${label} failed (${cmd} ${args.join(" ")}).`);
    if (!optional) process.exit(1);
    return false;
  }
  return true;
}

function installedBrowser() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA ?? "";
  const pf = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(Boolean);
  const paths = {
    darwin: [
      ["Google Chrome", "/Applications/Google Chrome.app"], ["Google Chrome", `${home}/Applications/Google Chrome.app`],
      ["Microsoft Edge", "/Applications/Microsoft Edge.app"],
    ],
    win32: [
      ...pf.map((p) => ["Google Chrome", path.join(p, "Google", "Chrome", "Application", "chrome.exe")]),
      ["Google Chrome", path.join(local, "Google", "Chrome", "Application", "chrome.exe")],
      ...pf.map((p) => ["Microsoft Edge", path.join(p, "Microsoft", "Edge", "Application", "msedge.exe")]),
    ],
    linux: [
      ["Google Chrome", "/opt/google/chrome/chrome"], ["Microsoft Edge", "/opt/microsoft/msedge/msedge"],
    ],
  }[process.platform] ?? [];
  return paths.find(([, p]) => p && fs.existsSync(p))?.[0] ?? null;
}

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  console.error(`Node.js ${process.versions.node} is too old: install Node 20 or newer from https://nodejs.org`);
  process.exit(1);
}

run("npm", ["install", "--no-fund", "--no-audit"], "Installing Node packages");
const browser = installedBrowser();
if (browser) {
  console.log(`\n→ Found ${browser}: the crawler will use it (no browser download needed).`);
} else if (!run("npx", ["playwright", "install", "chromium"], "Installing the Chromium browser for Playwright", { optional: true })) {
  console.error(
    "  Playwright's browser download is not available from Iran. Install Google Chrome (or Microsoft Edge)\n" +
      "  and rerun `npm run setup`; the crawler then uses it automatically.",
  );
}

// Python 3.9+ for the parser (only the coordinator needs it; crawling works without).
const crawlerOnly = !process.argv.includes("--parser");
const candidates = win ? [["py", ["-3"]], ["python", []], ["python3", []]] : [["python3", []], ["python", []]];
let python = null;
for (const [cmd, pre] of crawlerOnly ? [] : candidates) {
  const r = spawnSync(cmd, [...pre, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { encoding: "utf8", shell: win });
  const v = (r.stdout ?? "").trim();
  if (r.status === 0 && /^3\.(9|[1-9]\d)$/.test(v)) {
    python = [cmd, pre, v];
    break;
  }
}
if (crawlerOnly) {
  console.log("\n→ Skipping Python (only needed to parse the data: npm run setup-parser).");
} else if (!python) {
  console.error(
    "\n✗ Python 3.9+ not found. Install it (macOS: `brew install python` or python.org; Windows: python.org, tick " +
      "\"Add python.exe to PATH\"; Linux: `sudo apt install python3 python3-venv`), then rerun `npm run setup`.\n" +
      "  (Crawling works without Python; only parsing needs it.)",
  );
} else {
  const [cmd, pre, v] = python;
  const venvPython = win ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
  if (!fs.existsSync(venvPython)) run(cmd, [...pre, "-m", "venv", ".venv"], `Creating .venv with Python ${v}`);
  run(venvPython, ["-m", "pip", "install", "--quiet", "--upgrade", "pip"], "Updating pip");
  run(venvPython, ["-m", "pip", "install", "--quiet", "-r", "requirements.txt"], "Installing parser packages");
}

if (!fs.existsSync(CONFIG_FILE)) {
  // Only the name is saved; the part is given with every crawl (npm run crawl 3).
  const { writeConfig } = await import("./choose.mjs");
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  let name = "";
  while (!/^[\w.-]{1,40}$/.test(name)) {
    process.stdout.write("\nYour name, in English letters without spaces (e.g. sara or reza.k): ");
    const { value, done } = await lines.next();
    if (done) break;
    name = value.trim();
  }
  rl.close();
  if (!name) name = (os.userInfo().username || "crawler").replace(/[^\w.-]/g, "").slice(0, 40) || "crawler";
  writeConfig({ name, select: {} });
  console.log(`\n→ Saved your name "${name}" in ${CONFIG_FILE}.`);
} else {
  console.log(`\n→ ${CONFIG_FILE} already exists (kept).`);
}

console.log(`
Setup complete. Next:
  1. Export your MediLib cookies to medilib_cookies.json in this folder (GUIDE.md, step 4), then
        npm run login medilib_cookies.json
  2. npm run crawl N      (N = your part number; npm run parts shows the list)
     npm run status         (progress)
`);
