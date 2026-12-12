// Data-directory helpers: the append-only ledger and a lock so that only one
// crawler (or merge) writes to a data directory at a time.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

/**
 * Read data/ledger.jsonl. Later lines win.
 * ok:       id -> last successful capture record
 * failures: id -> number of failed attempts since the last success
 * errors:   id -> last error entry
 */
export async function loadLedger(file) {
  const ok = new Map();
  const failures = new Map();
  const errors = new Map();
  let lines = 0;
  try {
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a torn last line after a crash
      }
      lines += 1;
      const id = String(entry.id);
      if (entry.status === "ok") {
        ok.set(id, entry);
        failures.delete(id);
        errors.delete(id);
      } else if (entry.status === "error") {
        failures.set(id, (failures.get(id) ?? 0) + 1);
        errors.set(id, entry);
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { ok, failures, errors, lines };
}

export async function appendLedger(file, entry) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, `${JSON.stringify(entry)}\n`);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Take the data-directory lock or throw if another live process holds it. */
export function acquireLock(dataDir, purpose) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, ".lock");
  const mine = { pid: process.pid, host: os.hostname(), purpose, since: new Date().toISOString() };
  try {
    fs.writeFileSync(file, JSON.stringify(mine), { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let other = {};
    try {
      other = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      /* unreadable lock: treat as stale */
    }
    const live = other.host === os.hostname() && other.pid && processAlive(other.pid);
    if (live || (other.host && other.host !== os.hostname())) {
      throw new Error(
        `${dataDir} is in use by another ${other.purpose ?? "process"} (pid ${other.pid} on ${other.host}, since ${other.since}).\n` +
          `If that is not true (e.g. after a crash on another computer), delete ${file}.`,
      );
    }
    fs.writeFileSync(file, JSON.stringify(mine)); // stale lock from a crashed run
  }
  const release = () => {
    try {
      const cur = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cur.pid === process.pid && cur.host === os.hostname()) fs.rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
  };
  process.once("exit", release);
  return release;
}

export async function dirSize(dir) {
  let total = 0;
  let count = 0;
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    total += (await fsp.stat(path.join(dir, e.name))).size;
    count += 1;
  }
  return { bytes: total, files: count };
}
