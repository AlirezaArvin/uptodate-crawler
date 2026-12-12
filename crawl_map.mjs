#!/usr/bin/env node
// Re-crawl the public UpToDate directory tree ("the map") through the browser,
// then archive the previous map and write a diff (added / removed / renamed /
// moved pages) so the content crawl can pick up changes.
//
//   node crawl_map.mjs [--delay-ms 1500] [--max-pages N] [--graph uptodate_directory_graph.json]
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  ROOT_URL, classifyUrl, formatDuration, launchBrowser, openPage, sleep,
  verifyRobots, writeFileAtomic, writeJsonAtomic,
} from "./lib/medilib.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const delayMs = Number(opt("--delay-ms", 1500));
const maxPages = opt("--max-pages") ? Number(opt("--max-pages")) : Infinity;
const graphPath = path.resolve(opt("--graph", "uptodate_directory_graph.json"));
const historyDir = path.resolve(opt("--history-dir", "map_history"));
const checkpointPath = `${graphPath}.checkpoint.json`;
if (!Number.isInteger(delayMs) || delayMs < 1000) throw new Error("--delay-ms must be ≥ 1000");

const state = await loadCheckpoint();
const nodes = new Map(state.nodes.map((n) => [n.key, n]));
const edges = new Map(state.edges.map((e) => [`${e.from}\u0000${e.to}`, e]));
const visited = new Set(state.visited);
const queue = [...state.queue];
const queued = new Set([...visited, ...queue]);
const failures = new Map(Object.entries(state.failures ?? {}));

const { context, page } = await launchBrowser();
let stop = false;
process.once("SIGINT", () => (stop = true));
process.once("SIGTERM", () => (stop = true));
const started = Date.now();
let fetched = 0;
let consecutive = 0;

try {
  await verifyRobots(page, ["/uptodate/"]);
  while (queue.length && !stop && fetched < maxPages) {
    const key = queue.shift();
    const node = nodes.get(key);
    try {
      await openPage(page, node.url);
      const anchors = await page.evaluate(() =>
        [...document.querySelectorAll("a[href]")].map((a) => ({ href: a.href, title: a.textContent.replace(/\s+/g, " ").trim() })),
      );
      let position = 0;
      for (const a of anchors) {
        const target = classifyUrl(a.href);
        if (!target || target.key === key) continue;
        if (!nodes.has(target.key)) {
          nodes.set(target.key, { key: target.key, type: target.type, id: target.id, title: a.title || target.key, url: target.url });
        }
        const edgeKey = `${key}\u0000${target.key}`;
        const edge = edges.get(edgeKey) ?? { from: key, to: target.key, relation: "contains", occurrences: 0, positions: [] };
        edge.occurrences += 1;
        edge.positions.push(position++);
        edges.set(edgeKey, edge);
        if (target.type === "directory" && !queued.has(target.key)) {
          queued.add(target.key);
          queue.push(target.key);
        }
      }
      node.fetched = true;
      delete node.fetch_error;
      visited.add(key);
      fetched += 1;
      consecutive = 0;
      if (fetched % 25 === 0) {
        const eta = ((Date.now() - started) / fetched) * queue.length;
        console.log(`${visited.size} directories, ${queue.length} queued, ${nodes.size} nodes (~${formatDuration(eta)} left)`);
        await saveCheckpoint();
      }
    } catch (error) {
      consecutive += 1;
      const n = (failures.get(key) ?? 0) + 1;
      failures.set(key, n);
      node.fetch_error = error.message;
      console.error(`✗ ${key}: ${error.message}`);
      if (n < 3) queue.push(key);
      else visited.add(key);
      if (error.constructor.name === "AuthError" || consecutive >= 5) {
        console.error("Stopping: too many failures in a row.");
        stop = true;
      } else {
        await sleep(Math.min(600_000, 30_000 * 2 ** (consecutive - 1)));
      }
    }
    await sleep(delayMs);
  }
} finally {
  await context.close().catch(() => {});
}

await saveCheckpoint();
if (queue.length) {
  console.log(`Paused with ${queue.length} directories queued; rerun to continue (checkpoint: ${checkpointPath}).`);
  process.exit(stop ? 130 : 0);
}

const graph = buildGraph();
await fs.mkdir(historyDir, { recursive: true });
let previous = null;
try {
  previous = JSON.parse(await fs.readFile(graphPath, "utf8"));
  const stamp = (previous.generated_at ?? "unknown").replace(/[:.]/g, "-");
  await writeFileAtomic(path.join(historyDir, `graph-${stamp}.json.gz`), zlib.gzipSync(JSON.stringify(previous)));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
await writeJsonAtomic(graphPath, graph);
await fs.rm(checkpointPath, { force: true });
if (previous) {
  const diff = diffGraphs(previous, graph);
  const diffPath = path.join(historyDir, `diff-${graph.generated_at.replace(/[:.]/g, "-")}.json`);
  await writeJsonAtomic(diffPath, diff);
  console.log(`Diff: ${JSON.stringify(diff.summary)} → ${diffPath}`);
}
console.log(`Map complete: ${JSON.stringify(graph.stats)}`);

// ---------------------------------------------------------------------------

async function loadCheckpoint() {
  try {
    const cp = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
    console.log(`Resuming map crawl from ${cp.updated_at}.`);
    return cp;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {
      started_at: new Date().toISOString(),
      queue: ["directory:root"],
      visited: [],
      nodes: [{ key: "directory:root", type: "directory", id: null, title: "UpToDate", url: ROOT_URL }],
      edges: [],
      failures: {},
    };
  }
}

async function saveCheckpoint() {
  await writeJsonAtomic(checkpointPath, {
    started_at: state.started_at,
    updated_at: new Date().toISOString(),
    queue,
    visited: [...visited],
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    failures: Object.fromEntries(failures),
  });
}

function buildGraph() {
  const order = { directory: 0, article: 1, special_table_of_contents: 2 };
  const sorted = [...nodes.values()].sort(
    (a, b) => order[a.type] - order[b.type] || String(a.id).localeCompare(String(b.id), "en", { numeric: true }),
  );
  const edgeList = [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.positions[0] - b.positions[0]);
  const count = (t) => sorted.filter((n) => n.type === t).length;
  const failed = sorted.filter((n) => n.fetch_error).map((n) => ({ key: n.key, url: n.url, error: n.fetch_error }));
  const raw = edgeList.reduce((s, e) => s + e.occurrences, 0);
  return {
    schema_version: 1,
    source: { name: "MediLib UpToDate", root_url: ROOT_URL, scope: "Directory hierarchy and directory-to-page membership." },
    generated_at: new Date().toISOString(),
    roots: ["directory:root"],
    stats: {
      nodes: sorted.length,
      directory_nodes: count("directory"),
      article_nodes: count("article"),
      special_table_of_contents_nodes: count("special_table_of_contents"),
      edges: edgeList.length,
      raw_internal_link_occurrences: raw,
      duplicate_edge_occurrences: raw - edgeList.length,
      directory_pages_fetched: sorted.filter((n) => n.fetched).length,
    },
    crawl: {
      started_at: state.started_at,
      completed_at: new Date().toISOString(),
      delay_ms: delayMs,
      concurrency: 1,
      robots_txt_checked: true,
      failed_directory_pages: failed,
      status: failed.length ? "complete_with_errors" : "complete",
    },
    nodes: sorted,
    edges: edgeList,
  };
}

function diffGraphs(oldGraph, newGraph) {
  const index = (g) => new Map(g.nodes.map((n) => [n.key, n]));
  const parents = (g) => {
    const m = new Map();
    for (const e of g.edges) {
      if (!m.has(e.to)) m.set(e.to, new Set());
      m.get(e.to).add(e.from);
    }
    return m;
  };
  const a = index(oldGraph);
  const b = index(newGraph);
  const pa = parents(oldGraph);
  const pb = parents(newGraph);
  const brief = (n) => ({ key: n.key, id: n.id, title: n.title });
  const added = [...b.values()].filter((n) => !a.has(n.key)).map(brief);
  const removed = [...a.values()].filter((n) => !b.has(n.key)).map(brief);
  const renamed = [...b.values()]
    .filter((n) => a.has(n.key) && a.get(n.key).title !== n.title)
    .map((n) => ({ ...brief(n), old_title: a.get(n.key).title }));
  const moved = [...b.keys()]
    .filter((k) => a.has(k) && k.startsWith("article:"))
    .filter((k) => {
      const x = [...(pa.get(k) ?? [])].sort().join();
      const y = [...(pb.get(k) ?? [])].sort().join();
      return x !== y;
    })
    .map((k) => ({ key: k, title: b.get(k).title, old_parents: [...(pa.get(k) ?? [])], new_parents: [...(pb.get(k) ?? [])] }));
  const articles = (list) => list.filter((n) => n.key.startsWith("article:")).length;
  return {
    old_generated_at: oldGraph.generated_at,
    new_generated_at: newGraph.generated_at,
    summary: {
      added: added.length, added_articles: articles(added),
      removed: removed.length, removed_articles: articles(removed),
      renamed: renamed.length, moved_articles: moved.length,
    },
    added, removed, renamed, moved,
  };
}
