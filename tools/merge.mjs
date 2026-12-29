#!/usr/bin/env node
// Merge other people's data folders into yours (or into a fresh shared folder).
//
//   npm run merge -- ../from_sara/data ../from_reza/data            → into your data_dir
//   npm run merge -- --into merged_data data ../from_sara/data      → into a new folder
//
// Copies every captured page that the target does not have (or has in an older
// version), with its ledger record. Pages captured by both people are kept once
// (the newest capture; an older different version goes to raw/history/).
// Safe to repeat. Afterwards run `npm run parse` on the target.
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadOptions } from "../lib/config.mjs";
import { acquireLock, appendLedger, loadLedger } from "../lib/store.mjs";

const { options, rest } = loadOptions(process.argv.slice(2), { allowUnknown: true });
let target = options.data_dir;
const sources = [];
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i] === "--into") target = path.resolve(rest[++i]);
  else sources.push(path.resolve(rest[i]));
}
// Accept the folder a friend sent (".../sara_data" holding ledger.jsonl, or holding a data/ folder).
for (let i = 0; i < sources.length; i += 1) {
  if (!existsSync(path.join(sources[i], "ledger.jsonl")) && existsSync(path.join(sources[i], "data", "ledger.jsonl"))) {
    sources[i] = path.join(sources[i], "data");
  }
}
if (!sources.length) {
  console.error("Usage: npm run merge -- <other data folder> [...] [--into <target folder>]");
  process.exit(2);
}

acquireLock(target, "merge");
const targetLedgerPath = path.join(target, "ledger.jsonl");
const targetLedger = await loadLedger(targetLedgerPath);
await fs.mkdir(path.join(target, "raw", "history"), { recursive: true });

for (const source of sources) {
  if (path.resolve(source) === path.resolve(target)) continue;
  const ledgerFile = path.join(source, "ledger.jsonl");
  if (!existsSync(ledgerFile)) {
    console.error(`✗ ${source}: no ledger.jsonl here (is this a data folder?)`);
    continue;
  }
  const other = await loadLedger(ledgerFile);
  let added = 0;
  let updated = 0;
  let same = 0;
  let missing = 0;
  for (const [id, record] of other.ok) {
    const mine = targetLedger.ok.get(id);
    if (mine && (mine.sha256 === record.sha256 || Date.parse(mine.at) >= Date.parse(record.at))) {
      same += 1;
      continue;
    }
    const from = path.join(source, "raw", `${id}.json.gz`);
    if (!existsSync(from)) {
      missing += 1;
      continue;
    }
    const to = path.join(target, "raw", `${id}.json.gz`);
    if (mine && existsSync(to)) {
      await fs.rename(to, path.join(target, "raw", "history", `${id}@${mine.at.replace(/[:.]/g, "-")}.json.gz`));
    }
    await fs.copyFile(from, `${to}.tmp`);
    await fs.rename(`${to}.tmp`, to);
    const entry = { ...record, merged_from: record.crawler ?? path.basename(path.dirname(source)), merged_at: new Date().toISOString() };
    await appendLedger(targetLedgerPath, entry);
    targetLedger.ok.set(id, entry);
    if (mine) updated += 1;
    else added += 1;
  }
  // Older versions kept by the other crawler.
  let history = 0;
  const histDir = path.join(source, "raw", "history");
  for (const name of existsSync(histDir) ? await fs.readdir(histDir) : []) {
    const to = path.join(target, "raw", "history", name);
    if (!existsSync(to)) {
      await fs.copyFile(path.join(histDir, name), to);
      history += 1;
    }
  }
  console.log(
    `${source}: +${added} new, ${updated} newer versions, ${same} already present` +
      (missing ? `, ${missing} listed but raw file missing` : "") + (history ? `, ${history} history files` : ""),
  );
}
console.log(`Target ${target} now has ${targetLedger.ok.size} captured pages. Next: npm run parse${target !== options.data_dir ? ` -- --data-dir "${target}"` : ""}`);
