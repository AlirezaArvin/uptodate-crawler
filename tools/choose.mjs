#!/usr/bin/env node
// Ask for your name and the part you crawl, and write crawler.config.jsonc.
//   npm run choose                          asks (also run by `npm run setup` when there is no config yet)
//   npm run choose -- --name sara --part 3  no questions (part numbers as in the list)
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONFIG_EXAMPLE, CONFIG_FILE, readConfigFile } from "../lib/config.mjs";
import { SiteMap, parts } from "../lib/plan.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function writeConfig({ name, select }) {
  const file = path.join(root, CONFIG_FILE);
  let text = fs.readFileSync(path.join(root, CONFIG_EXAMPLE), "utf8");
  text = text.replace(/"crawler_name":\s*"[^"]*"/, `"crawler_name": ${JSON.stringify(name)}`);
  for (const key of ["sections", "specialties", "directories", "articles"]) {
    text = text.replace(new RegExp(`"${key}":\\s*\\[[^\\]]*\\]`), `"${key}": ${JSON.stringify(select[key] ?? [])}`);
  }
  fs.writeFileSync(file, text);
  return file;
}

export async function choose(argv = []) {
  const map = SiteMap.load(path.join(root, "uptodate_directory_graph.json"));
  const all = parts(map);
  const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  if (flag("--part")) {
    const nums = flag("--part").split(",").map(Number);
    const name = flag("--name") ?? readConfigFile(path.join(root, CONFIG_FILE)).crawler_name;
    if (!/^[\w.-]{1,40}$/.test(name ?? "")) throw new Error("--name: English letters, digits, '.', '_' or '-'");
    if (!nums.every((n) => Number.isInteger(n) && n >= 1 && n <= all.length)) throw new Error(`--part: numbers from 1 to ${all.length}`);
    const picked = nums.map((n) => all[n - 1]);
    const select = {};
    for (const p of picked) for (const [k, v] of Object.entries(p.select)) select[k] = [...(select[k] ?? []), ...v];
    writeConfig({ name, select });
    console.log(`✓ Saved: ${name} crawls ${picked.map((p) => p.label).join(" + ")} (${picked.reduce((s, p) => s + p.pages, 0)} articles).`);
    return;
  }
  if (argv.includes("--list")) {
    all.forEach((p, i) => console.log(`  ${String(i + 1).padStart(2)}. ${p.label.padEnd(58)} ${String(p.pages).padStart(5)} articles`));
    return;
  }
  const current = readConfigFile(path.join(root, CONFIG_FILE));
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const question = async (q) => {
    process.stdout.write(q);
    const { value, done } = await lines.next();
    if (done) throw new Error("no answer (input closed)");
    return value;
  };
  try {
    let name = "";
    while (!/^[\w.-]{1,40}$/.test(name)) {
      const hint = current.crawler_name && current.crawler_name !== "your-name" ? ` [${current.crawler_name}]` : "";
      name = (await question(`\nYour name, in English letters without spaces (e.g. sara or reza.k)${hint}: `)).trim()
        || (hint ? current.crawler_name : "");
      if (!/^[\w.-]{1,40}$/.test(name)) console.log("  Use only English letters, digits, '.', '_' or '-'.");
    }
    console.log("\nWhich part do you crawl? (the coordinator tells you)\n");
    all.forEach((p, i) => console.log(`  ${String(i + 1).padStart(2)}. ${p.label.padEnd(58)} ${String(p.pages).padStart(5)} articles`));
    let picked = [];
    while (!picked.length) {
      const answer = await question("\nNumber(s), e.g. 3  or  3,7: ");
      const nums = answer.split(/[,\s]+/).filter(Boolean).map(Number);
      if (nums.length && nums.every((n) => Number.isInteger(n) && n >= 1 && n <= all.length)) picked = nums.map((n) => all[n - 1]);
      else console.log(`  Type numbers from 1 to ${all.length}.`);
    }
    const select = {};
    for (const p of picked) for (const [k, v] of Object.entries(p.select)) select[k] = [...(select[k] ?? []), ...v];
    const file = writeConfig({ name, select });
    console.log(`\n✓ Saved: ${name} crawls ${picked.map((p) => p.label).join(" + ")} (${picked.reduce((s, p) => s + p.pages, 0)} articles).`);
    console.log(`  (settings file: ${path.basename(file)})`);
  } finally {
    rl.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await choose(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}
