#!/usr/bin/env node
// Explore the map to decide who crawls what.
//
//   npm run list                       sections and specialties with page counts
//   npm run list -- anaphylaxis        directories whose name contains the text (id, path, pages)
//   npm run list -- --dir 683          sub-directories and pages of one directory
import { loadOptions } from "../lib/config.mjs";
import { SiteMap } from "../lib/plan.mjs";

const { options, rest } = loadOptions(process.argv.slice(2), { allowUnknown: true });
const map = SiteMap.load(options.map_file);
const pad = (v, n) => String(v).padStart(n);
const GRAPHICS_PER_PAGE = 3; // rough average, for time estimates only
const estimate = (pages) => {
  const seconds = pages * (1 + GRAPHICS_PER_PAGE) * (3.5 + (options.delay_ms + options.delay_jitter_ms / 2) / 1000);
  return seconds > 86_400 ? `${(seconds / 86_400).toFixed(1)} d` : `${(seconds / 3600).toFixed(1)} h`;
};

const dirFlag = rest.indexOf("--dir");
if (dirFlag >= 0) {
  const [key] = map.resolveDirectory(rest[dirFlag + 1]);
  console.log(`${map.nodes.get(key).id}  ${map.pathOf(key)}  (${map.directoryArticles(key).length} pages in total)\n`);
  for (const child of map.children.get(key) ?? []) {
    const n = map.nodes.get(child);
    if (child.startsWith("directory:")) {
      console.log(`  dir  ${pad(n.id, 6)}  ${pad(map.directoryArticles(child).length, 5)} pages  ${n.title}`);
    } else if (child.startsWith("article:")) {
      console.log(`  page ${pad(n.id, 6)}               ${n.title}`);
    }
  }
} else if (rest.length) {
  const text = rest.join(" ");
  const found = map.searchDirectories(text);
  if (!found.length) console.log(`No directory name contains "${text}".`);
  for (const d of found) console.log(`${pad(d.id, 6)}  ${pad(d.articles, 5)} pages  ${d.path}`);
  console.log(`\nUse an id in crawler.config.jsonc → "directories": [${found[0]?.id ?? 683}]`);
} else {
  console.log("Sections (value for \"sections\"):            pages   est. time incl. graphics");
  let total = 0;
  for (const [section, label] of [["clinical", "Clinical topics"], ["whatsnew", "What's new"], ["patient", "Patient education"], ["calculators", "Calculators"], ["drugs", "Drug information"]]) {
    const n = section === "clinical" ? map.specialties.reduce((s, x) => s + x.own.length, 0) : map.sectionArticles(section).length;
    total += n;
    console.log(`  ${section.padEnd(12)} ${label.padEnd(28)} ${pad(n, 6)}   ${estimate(n)}`);
  }
  console.log(`  ${"all".padEnd(12)} ${"".padEnd(28)} ${pad(total, 6)}   ${estimate(total)}`);
  console.log("\nClinical specialties (value for \"specialties\": name or id).");
  console.log("'own' = topics counted under this specialty when splitting (each topic belongs to the first");
  console.log("specialty that lists it); 'all' = every topic the specialty lists.\n");
  console.log("    id    own    all   est. time   specialty");
  for (const s of map.specialties) {
    console.log(`  ${pad(s.id, 4)} ${pad(s.own.length, 6)} ${pad(s.all.length, 6)}   ${estimate(s.own.length).padStart(8)}   ${s.title}`);
  }
  console.log(`\nMap generated ${map.graph.generated_at}. Time estimates assume ~${GRAPHICS_PER_PAGE} graphics per page at your delay_ms.`);
  console.log("Drug information and patient education can be split by directory: npm run list -- --dir 10   (or --dir 3)");
}
