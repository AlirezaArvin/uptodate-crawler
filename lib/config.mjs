// Settings for one crawler person/machine: crawler.config.jsonc (JSON with
// comments), overridden by command-line flags.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_FILE = "crawler.config.jsonc";
export const CONFIG_EXAMPLE = "crawler.config.example.jsonc";
// Agreed with MediLib: at most this many page loads per account per day, and at least
// MIN_DELAY_MS between two pages (so 500 pages spread over 8-12 hours, not 1-2).
export const MAX_DAILY_LIMIT = 500;
export const MIN_DELAY_MS = 30_000;
export const SECTIONS = ["clinical", "whatsnew", "patient", "calculators", "drugs", "discovered"];

export const DEFAULTS = {
  crawler_name: os.userInfo().username || os.hostname(),
  data_dir: "data",
  map_file: "uptodate_directory_graph.json",
  profile_dir: ".medilib-browser-profile",
  browser: "auto",
  // what to crawl (union of all four)
  sections: [],
  specialties: [],
  directories: [],
  articles: [],
  exclusive_specialties: true,
  start_from: null,
  graphics: true,
  // pace and safety
  delay_ms: 60_000,
  delay_jitter_ms: 30_000,
  timeout_ms: 60_000,
  max_attempts: 3,
  max_consecutive_failures: 5,
  cooldown_minutes: 30,
  max_cooldowns: 3,
  max_outage_minutes: 240,
  daily_limit: 500,
  refresh_older_than_days: null,
  keep_awake: true,
  headed: false,
  block_assets: false,
  limit: null,
  max_pages: null,
};

/** Parse JSON that may contain // and /* *\/ comments and trailing commas. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i += 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[\]}])/g, "$1"));
}

export function readConfigFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return parseJsonc(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${file}: ${error.message}`);
  }
}

const list = (v) => (v === null || v === undefined || v === "" ? [] : Array.isArray(v) ? v : [v]);
const splitList = (s) => String(s).split(",").map((x) => x.trim()).filter(Boolean);

/**
 * Load config + CLI flags. Returns { options, rest } where rest holds
 * flags this module does not know (for tools with their own flags).
 */
export function loadOptions(argv, { allowUnknown = false } = {}) {
  const cli = {};
  const cliSelect = { sections: [], specialties: [], directories: [], articles: [] };
  const rest = [];
  let configPath = path.resolve(CONFIG_FILE);
  const value = (i) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new Error(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const num = () => Number(value(i++));
    if (a === "--help" || a === "-h") cli.help = true;
    else if (a === "--config") configPath = path.resolve(value(i++));
    else if (a === "--name") cli.crawler_name = value(i++);
    else if (a === "--section" || a === "--scope") cliSelect.sections.push(...splitList(value(i++)));
    // Specialty names can contain commas ("Obstetrics, Gynecology and Women's Health"): no splitting.
    else if (a === "--specialty") cliSelect.specialties.push(value(i++));
    else if (a === "--directory" || a === "--directory-id") cliSelect.directories.push(value(i++));
    else if (a === "--article" || a === "--article-id") cliSelect.articles.push(value(i++));
    else if (a === "--part") cli.part = value(i++);
    // Bare numbers are parts too: `npm run crawl 3`, `npm run crawl 10 12 16` (no "--" needed,
    // which PowerShell's npm would drop).
    else if (/^\d+(,\d+)*$/.test(a)) cli.part = cli.part === undefined ? a : `${cli.part},${a}`;
    else if (a === "--from") cli.start_from = value(i++);
    else if (a === "--limit") cli.limit = num();
    else if (a === "--max-pages") cli.max_pages = num();
    else if (a === "--delay-ms") cli.delay_ms = num();
    else if (a === "--timeout-ms") cli.timeout_ms = num();
    else if (a === "--data-dir") cli.data_dir = value(i++);
    else if (a === "--map" || a === "--graph") cli.map_file = value(i++);
    else if (a === "--profile-dir") cli.profile_dir = value(i++);
    else if (a === "--max-attempts") cli.max_attempts = num();
    else if (a === "--max-consecutive-failures") cli.max_consecutive_failures = num();
    else if (a === "--refresh-older-than-days") cli.refresh_older_than_days = num();
    else if (a === "--max-outage-minutes") cli.max_outage_minutes = num();
    else if (a === "--daily-limit") cli.daily_limit = num();
    else if (a === "--retry-failed") cli.retry_failed = true;
    else if (a === "--no-graphics") cli.graphics = false;
    else if (a === "--block-assets") cli.block_assets = true;
    else if (a === "--headed") cli.headed = true;
    else if (a === "--browser") cli.browser = value(i++);
    else if (a === "--no-keep-awake") cli.keep_awake = false;
    else if (a === "--list-targets" || a === "--plan") cli.list_targets = true;
    else if (a === "--all-specialty-topics") cli.exclusive_specialties = false;
    else if (allowUnknown) rest.push(a);
    else throw new Error(`Unknown argument: ${a} (see --help)`);
  }

  const file = readConfigFile(configPath);
  const unknown = Object.keys(file).filter((k) => !(k in DEFAULTS) && !k.startsWith("_"));
  if (unknown.length) throw new Error(`Unknown setting(s) in ${path.basename(configPath)}: ${unknown.join(", ")}`);
  const options = { ...DEFAULTS, ...file, ...cli };
  if (cli.part !== undefined) options.part = cli.part;
  // A selection on the command line replaces the config file's selection.
  if (Object.values(cliSelect).some((v) => v.length)) Object.assign(options, cliSelect);
  for (const k of ["sections", "specialties", "directories", "articles"]) options[k] = list(options[k]).map(String);
  options.config_path = fs.existsSync(configPath) ? configPath : null;
  validate(options);
  options.data_dir = path.resolve(options.data_dir);
  options.map_file = path.resolve(options.map_file);
  options.profile_dir = path.resolve(options.profile_dir);
  return { options, rest };
}

function validate(o) {
  if (!["auto", "chromium", "chrome", "msedge"].includes(o.browser)) {
    throw new Error('browser must be "auto", "chromium", "chrome" or "msedge"');
  }
  for (const s of o.sections) {
    if (s !== "all" && !SECTIONS.includes(s)) throw new Error(`Unknown section "${s}". Use: all, ${SECTIONS.join(", ")}`);
  }
  if (!/^[\w.-]{1,40}$/.test(String(o.crawler_name))) {
    throw new Error("crawler_name: use 1-40 letters, digits, '.', '_' or '-'");
  }
  const ints = {
    delay_ms: MIN_DELAY_MS, delay_jitter_ms: 0, timeout_ms: 5000, max_attempts: 1, max_consecutive_failures: 1,
    cooldown_minutes: 0, max_cooldowns: 0, max_outage_minutes: 1,
  };
  for (const [k, min] of Object.entries(ints)) {
    if (!Number.isFinite(o[k]) || o[k] < min) throw new Error(`${k} must be a number ≥ ${min}`);
  }
  if (!Number.isInteger(o.daily_limit) || o.daily_limit < 1 || o.daily_limit > MAX_DAILY_LIMIT) {
    throw new Error(`daily_limit must be a whole number from 1 to ${MAX_DAILY_LIMIT} (the limit agreed with MediLib)`);
  }
  for (const k of ["limit", "max_pages", "refresh_older_than_days"]) {
    if (o[k] !== null && o[k] !== undefined && (!Number.isFinite(o[k]) || o[k] < (k === "refresh_older_than_days" ? 0 : 1))) {
      throw new Error(`${k} must be a positive number or null`);
    }
  }
}

export function hasSelection(o) {
  return o.part !== undefined || o.sections.length + o.specialties.length + o.directories.length + o.articles.length > 0;
}
