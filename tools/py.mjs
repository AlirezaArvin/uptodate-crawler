#!/usr/bin/env node
// Run a Python script with the project's .venv on any OS:  node tools/py.mjs script.py [args]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const win = process.platform === "win32";
const venv = win ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
let cmd = venv;
let pre = [];
if (!fs.existsSync(venv)) {
  console.error("(.venv not found: using the system Python; run `npm run setup` to create it)");
  [cmd, pre] = win ? ["py", ["-3"]] : ["python3", []];
}
const r = spawnSync(cmd, [...pre, ...process.argv.slice(2)], { stdio: "inherit" });
if (r.error) {
  console.error(`Could not start Python (${r.error.message}). Run \`npm run setup\`.`);
  process.exit(1);
}
process.exit(r.status ?? 1);
