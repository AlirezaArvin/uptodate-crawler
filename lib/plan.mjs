// The directory map ("graph") and the crawl plan built from a selection.
import fs from "node:fs";
import { BASE_URL } from "./medilib.mjs";

export const SECTION_ORDER = ["clinical", "whatsnew", "patient", "calculators", "drugs"];
export const RESERVED_ROOTS = {
  drugs: "Drug Information",
  patient: "Patient Education",
  calculators: "Calculators",
  whatsnew: "What's New",
};
const NON_SPECIALTY_ROOTS = new Set([
  "Drug Information", "Patient Education", "Calculators", "What's New",
  "Practice Changing Updates", "Authors and Editors",
]);

export class SiteMap {
  constructor(graph) {
    this.graph = graph;
    this.nodes = new Map(graph.nodes.map((n) => [n.key, n]));
    this.children = new Map();
    this.parents = new Map();
    for (const edge of [...graph.edges].sort((a, b) => a.positions[0] - b.positions[0])) {
      if (!this.children.has(edge.from)) this.children.set(edge.from, []);
      this.children.get(edge.from).push(edge.to);
      if (!this.parents.has(edge.to)) this.parents.set(edge.to, []);
      this.parents.get(edge.to).push(edge.from);
    }
    this.rootChildren = this.children.get("directory:root") ?? [];
    this.rootByTitle = new Map(this.rootChildren.map((k) => [this.title(k), k]));
    this.depth = new Map([["directory:root", 0]]);
    const queue = ["directory:root"];
    while (queue.length) {
      const k = queue.shift();
      for (const c of this.children.get(k) ?? []) {
        if (c.startsWith("directory:") && !this.depth.has(c)) {
          this.depth.set(c, this.depth.get(k) + 1);
          queue.push(c);
        }
      }
    }
    this.#indexSections();
  }

  static load(file) {
    if (!fs.existsSync(file)) throw new Error(`Map file not found: ${file}`);
    return new SiteMap(JSON.parse(fs.readFileSync(file, "utf8")));
  }

  title(key) {
    return this.nodes.get(key)?.title ?? key;
  }

  /** Shortest path of titles from the root, e.g. "Allergy and Immunology > Anaphylaxis". */
  pathOf(key) {
    const titles = [];
    let k = key;
    const seen = new Set();
    while (k && k !== "directory:root" && !seen.has(k)) {
      seen.add(k);
      titles.unshift(this.title(k));
      const ups = (this.parents.get(k) ?? []).filter((p) => this.depth.has(p));
      k = ups.sort((a, b) => this.depth.get(a) - this.depth.get(b))[0];
    }
    return titles.join(" > ");
  }

  /** Articles under a directory (breadth-first, map order), skipping some subdirectories. */
  walk(startKey, skipDirs = new Set()) {
    const articles = [];
    const dirs = new Set();
    const queue = [startKey];
    while (queue.length) {
      const key = queue.shift();
      if (dirs.has(key) || (key !== startKey && skipDirs.has(key))) continue;
      dirs.add(key);
      for (const child of this.children.get(key) ?? []) {
        if (child.startsWith("article:")) articles.push(child);
        else if (child.startsWith("directory:")) queue.push(child);
      }
    }
    return { articles: [...new Set(articles)], dirs };
  }

  #indexSections() {
    // Directories/articles of the non-clinical sections.
    this.reservedDirs = new Set();
    this.reservedArticles = new Map();
    for (const [section, title] of Object.entries(RESERVED_ROOTS)) {
      const key = this.rootByTitle.get(title);
      if (!key) continue;
      const { articles, dirs } = this.walk(key);
      dirs.forEach((d) => this.reservedDirs.add(d));
      for (const a of articles) {
        if (!this.reservedArticles.has(a) || section === "patient") this.reservedArticles.set(a, section);
      }
    }
    const pcu = this.rootByTitle.get("Practice Changing Updates");
    if (pcu?.startsWith("article:")) this.reservedArticles.set(pcu, "whatsnew");
    // Drug Information also lists patient-education pages: those belong to "patient".
    for (const [a, s] of this.reservedArticles) {
      if (s === "drugs" && /^Patient education/i.test(this.title(a))) this.reservedArticles.set(a, "patient");
    }

    // Clinical topics by specialty. A topic listed under several specialties is
    // "owned" by the first one in map order, so a split by specialty has no overlap.
    this.specialties = [];
    this.owner = new Map();
    for (const key of this.rootChildren) {
      if (!key.startsWith("directory:") || NON_SPECIALTY_ROOTS.has(this.title(key))) continue;
      const all = this.walk(key, this.reservedDirs).articles.filter((a) => !this.reservedArticles.has(a));
      const own = [];
      for (const a of all) {
        if (!this.owner.has(a)) {
          this.owner.set(a, key);
          own.push(a);
        }
      }
      this.specialties.push({ key, id: this.nodes.get(key).id, title: this.title(key), all, own });
    }
  }

  sectionArticles(section) {
    return [...this.reservedArticles].filter(([, s]) => s === section).map(([a]) => a);
  }

  /** Resolve a specialty given as id or (part of) its name. */
  resolveSpecialty(spec) {
    const s = String(spec).trim().toLowerCase();
    const exact = this.specialties.filter((x) => String(x.id) === s || x.title.toLowerCase() === s);
    if (exact.length) return exact[0];
    const partial = this.specialties.filter((x) => x.title.toLowerCase().includes(s));
    if (partial.length === 1) return partial[0];
    const names = (partial.length ? partial : this.specialties).map((x) => `  ${x.id}  ${x.title}`).join("\n");
    throw new Error(`Specialty "${spec}" is ${partial.length ? "ambiguous" : "unknown"}. Choose one of:\n${names}`);
  }

  /** Resolve a directory given as id, a "A > B > C" path (or its tail), or a unique name. */
  resolveDirectory(spec) {
    const raw = String(spec).trim();
    if (/^\d+$/.test(raw)) {
      const key = `directory:${raw}`;
      if (!this.nodes.has(key)) throw new Error(`Directory ${raw} is not in the map.`);
      return [key];
    }
    const want = raw.split(">").map((p) => p.trim().toLowerCase()).filter(Boolean);
    const dirs = [...this.nodes.values()].filter((n) => n.type === "directory" && n.key !== "directory:root");
    const matches = dirs.filter((n) => {
      const p = this.pathOf(n.key).split(" > ").map((x) => x.toLowerCase());
      return want.length <= p.length && want.every((w, i) => p[p.length - want.length + i] === w);
    });
    const full = matches.filter((n) => this.pathOf(n.key).toLowerCase() === want.join(" > "));
    if (full.length === 1) return [full[0].key];
    if (matches.length === 1) return [matches[0].key];
    if (matches.length === 0) throw new Error(`No directory named "${spec}". Search with: npm run list -- "${raw}"`);
    const shown = matches.slice(0, 15).map((n) => `  ${n.id}  ${this.pathOf(n.key)}`).join("\n");
    throw new Error(`Directory name "${spec}" is ambiguous; use its id or a longer path:\n${shown}`);
  }

  /** Directories whose title contains the text. */
  searchDirectories(text) {
    const s = text.toLowerCase();
    return [...this.nodes.values()]
      .filter((n) => n.type === "directory" && n.title.toLowerCase().includes(s))
      .map((n) => ({ id: n.id, key: n.key, path: this.pathOf(n.key), articles: this.directoryArticles(n.key).length }));
  }

  directoryArticles(key) {
    const skip = this.reservedDirs.has(key) ? new Set() : this.reservedDirs;
    return this.walk(key, skip).articles;
  }
}

/**
 * Build the ordered crawl plan: [{ id, title, url, section, group }].
 * Selection is the union of articles, directories, sections (+ specialties).
 * With { includeDone: true } pages that are already captured stay in the list.
 */
export function buildPlan(map, options, ledger, { includeDone = false } = {}) {
  const plan = [];
  const planned = new Set();
  const add = (key, section, group) => {
    if (planned.has(key)) return;
    planned.add(key);
    const n = map.nodes.get(key);
    if (n) plan.push({ id: n.id, title: n.title, url: n.url, section, group });
    else {
      const id = key.replace("article:", "");
      plan.push({ id, title: `page ${id}`, url: `${BASE_URL}/uptodate/show/${id}`, section, group });
    }
  };

  for (const id of options.articles) add(`article:${id}`, "selected", "selected articles");

  for (const spec of options.directories) {
    for (const key of map.resolveDirectory(spec)) {
      const group = map.pathOf(key);
      for (const a of map.directoryArticles(key)) add(a, "directory", group);
    }
  }

  let sections = options.sections.includes("all") ? [...SECTION_ORDER] : [...options.sections];
  if (options.specialties.length && !sections.includes("clinical")) sections.unshift("clinical");
  sections = SECTION_ORDER.filter((s) => sections.includes(s)).concat(sections.includes("discovered") ? ["discovered"] : []);
  for (const section of sections) {
    if (section === "clinical") {
      const chosen = options.specialties.length
        ? options.specialties.map((s) => map.resolveSpecialty(s))
        : map.specialties;
      for (const sp of chosen) {
        for (const a of options.exclusive_specialties ? sp.own : sp.all) add(a, "clinical", sp.title);
      }
    } else if (section === "discovered") {
      const known = new Set(map.graph.nodes.filter((n) => n.type === "article").map((n) => String(n.id)));
      const graphicIds = new Set([...ledger.ok.values()].flatMap((r) => r.links?.graphics ?? []).map(String));
      for (const record of ledger.ok.values()) {
        for (const id of [...(record.links?.topics ?? []), ...(record.links?.drugs ?? []), ...(record.links?.other ?? [])]) {
          const s = String(id);
          if (!known.has(s) && !graphicIds.has(s)) {
            known.add(s);
            add(`article:${s}`, "discovered", "discovered");
          }
        }
      }
    } else {
      for (const a of map.sectionArticles(section)) add(a, section, RESERVED_ROOTS[section]);
    }
  }

  let result = plan;
  if (options.start_from) result = result.slice(findStart(result, options.start_from));
  if (options.refresh_older_than_days !== null && options.refresh_older_than_days !== undefined) {
    const cutoff = Date.now() - options.refresh_older_than_days * 86_400_000;
    result = result.map((p) => {
      const rec = ledger.ok.get(String(p.id));
      return rec && Date.parse(rec.at) < cutoff ? { ...p, refresh: true } : p;
    });
  }
  if (!includeDone) result = result.filter((p) => p.refresh || !ledger.ok.has(String(p.id)));
  if (options.max_pages) result = result.slice(0, options.max_pages);
  return result;
}

/** Index of the plan item matching a page id, a page title, or a group (specialty/directory) name. */
export function findStart(plan, spec) {
  const s = String(spec).trim().toLowerCase();
  let i = plan.findIndex((p) => String(p.id) === s);
  if (i < 0) i = plan.findIndex((p) => p.title.toLowerCase() === s);
  if (i < 0) i = plan.findIndex((p) => p.group.toLowerCase() === s || p.group.toLowerCase().endsWith(`> ${s}`));
  if (i < 0) i = plan.findIndex((p) => p.title.toLowerCase().includes(s));
  if (i < 0) i = plan.findIndex((p) => p.group.toLowerCase().includes(s));
  if (i < 0) throw new Error(`start_from "${spec}" matches no page or group in the selected plan.`);
  return i;
}

/** Every numbered part people can take (`--part N`). Parts never overlap. */
export function parts(map) {
  const list = map.specialties.map((s) => ({
    label: s.title, pages: s.own.length, select: { specialties: [s.title] },
  }));
  for (const id of [763, 764, 765, 766]) {
    const [key] = map.resolveDirectory(String(id));
    list.push({ label: `Drug information: ${map.title(key)}`, pages: map.directoryArticles(key).length, select: { directories: [String(id)] } });
  }
  list.push({ label: "Patient education", pages: map.sectionArticles("patient").length, select: { sections: ["patient"] } });
  list.push({
    label: "Calculators + What's new",
    pages: map.sectionArticles("calculators").length + map.sectionArticles("whatsnew").length,
    select: { sections: ["calculators", "whatsnew"] },
  });
  return list;
}

/** Replace the selection with the given part numbers ("3" or "3,7"). Returns the labels. */
export function applyParts(map, options) {
  const all = parts(map);
  const nums = String(options.part).split(",").map((x) => Number(x.trim()));
  if (!nums.length || !nums.every((n) => Number.isInteger(n) && n >= 1 && n <= all.length)) {
    throw new Error(`Part must be a number from 1 to ${all.length} (or several: 10 12 16). See the list: npm run parts`);
  }
  for (const k of ["sections", "specialties", "directories", "articles"]) options[k] = [];
  for (const n of nums) for (const [k, v] of Object.entries(all[n - 1].select)) options[k].push(...v);
  return nums.map((n) => `${n}. ${all[n - 1].label}`);
}
