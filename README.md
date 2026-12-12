# MediLib UpToDate crawler

Private research project: capture UpToDate pages from medilib.ir with a logged-in
browser, then turn them into structured JSON and chunks for a RAG (retrieval-augmented) system.
Several people can crawl different parts on their own computers (macOS, Windows, Linux)
and merge the results.

```
crawl.mjs        →  data/raw/<id>.json.gz + data/ledger.jsonl   (raw page capture, per person)
tools/merge.mjs  →  everyone's data/ folders combined into one
parse_pages.py   →  data/parsed/<id>.json + data/assets/*       (offline, re-runnable)
export_rag.py    →  data/rag/documents.jsonl + data/rag/chunks.jsonl
```

Crawling stores the **raw page HTML** and never interprets it; all interpretation happens
offline. A parsing mistake is fixed by re-running the parser, never by crawling again.

> Crawl from a computer **in Iran with VPN off**: ArvanCloud (MediLib's CDN) blocks foreign
> IPs after a few pages. Background: [docs/SERVER_CRAWL_FINDINGS_AND_LOCAL_DECISION.md](docs/SERVER_CRAWL_FINDINGS_AND_LOCAL_DECISION.md).

## 1. Install (once per computer)

You need **Node.js 20+** ([nodejs.org](https://nodejs.org)), **Google Chrome** (or Microsoft Edge),
**Python 3.9+** (for parsing; on Windows tick "Add python.exe to PATH") and **git**. Then:

```bash
git clone <repo> uptodate-crawler
cd uptodate-crawler
npm run setup
```

`setup` installs the packages, creates the Python environment `.venv`, and creates your own
settings file `crawler.config.jsonc`. The crawler drives your installed Chrome/Edge, because
Playwright's own browser download is not available from Iran.

## 2. Log in (once; the session lasts months)

MediLib login needs a phone number, reCAPTCHA and an SMS code, so you log in yourself and hand
the session to the crawler:

1. In your normal browser, log in to medilib.ir and open any UpToDate article.
2. With the **Cookie-Editor** extension: Export → JSON → save as `medilib_cookies.json` in the project folder.
3. `npm run login -- medilib_cookies.json` → it checks full-article access and deletes the file.

`npm run login` without a file just checks that the session still works.
Don't press "log out" in that browser afterwards. `.medilib-browser-profile/` now holds the
session: treat it like a password (it is git-ignored, never share it).

**Accounts:** ideally each person uses their own MediLib account. If you share one account,
the site may end other sessions: the crawler then stops with exit code 3 and you log in again.

## 3. Choose what you crawl

Agree who crawls what, then each person edits **their own** `crawler.config.jsonc`
(comments in the file explain every setting):

```jsonc
"crawler_name": "sara",
"sections": [],                                     // "all", "clinical", "whatsnew", "patient", "calculators", "drugs", "discovered"
"specialties": ["Cardiovascular Medicine", "Neurology"],   // clinical specialties (name or id)
"directories": [],                                  // any map directory: id or path, e.g. 683
"articles": []                                      // single page ids
```

The selection is the union of the four lists. Helpers:

```bash
npm run list                         # sections + specialties with page counts and time estimates
npm run list -- anaphylaxis          # find directories by name → id and path
npm run list -- --dir 10             # what is inside a directory (here: Drug Information)
npm run crawl -- --plan              # your exact page list (done/todo)
```

**No overlap between people:** a clinical topic listed under several specialties belongs only to
the *first* specialty in the map (`own` column in `npm run list`), so a split by specialty never
crawls a topic twice. Sections (`clinical`, `drugs`, `patient`, …) do not overlap either.
Graphics shared by topics of two people may be captured twice; merging keeps one copy.

Example split for three people (21,375 pages in total):

| person | settings | pages |
|---|---|---|
| A | `"specialties": [6, 7, 8, 9, 11, 12]` (Allergy … Endocrinology) | 4,349 clinical topics |
| B | `"specialties": [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]` (Family Medicine … Sleep) | 6,180 clinical topics |
| C | `"sections": ["drugs", "patient", "calculators", "whatsnew"]` | 10,846 pages |

Clinical topics come with most of the graphics (several per topic), drug and patient pages with few,
so C gets more pages. Rebalancing later is easy: after a day, compare `npm run status`, and move
specialties nobody has started yet from one config to another. Nothing already captured is lost.

## 4. Crawl

```bash
npm run crawl            # crawls your selection; rerun the same command to continue
npm run status           # progress per specialty/directory, next page, errors, time left
```

* Pages come one at a time with a 5–7 s pause; each topic's graphics (tables, figures, algorithms,
  pictures) are captured right after it, with images embedded.
* **Stopping and continuing:** Ctrl+C stops after the current page (twice: immediately). Closing the
  terminal, a crash or a power cut lose at most the current page. `npm run crawl` always continues
  where it stopped: the ledger `data/ledger.jsonl` records every captured page.
* **Jump to a topic:** `npm run crawl -- --from 390` (or a page title, or a specialty/directory name),
  or `"start_from"` in the config. Pages before it are not lost; they are just not visited in this run.
* **One-off selection** without editing the config: `npm run crawl -- --specialty Neurology`,
  `--directory 683`, `--article 392`, `--section drugs`.
* **The computer stays awake** while crawling (`keep_awake`). On a laptop keep it plugged in; on a
  Mac, closing the lid still sleeps unless an external display is attached.

What happens when things go wrong:

| situation | what the crawler does | what you do |
|---|---|---|
| Internet/Wi-Fi drops, VPN switches, laptop wakes up | waits (1 min, then longer, up to `max_outage_minutes` = 4 h) and retries the same page | nothing; or Ctrl+C and rerun later |
| Site refuses (HTTP 403/429/5xx, check page does not clear) | backs off 1, 2, 4… min; after 5 failures in a row pauses 30 min (up to 3 times) | if it ends with **exit 4**: wait an hour or two, turn VPN off, raise `delay_ms` (e.g. 10000), rerun |
| Login lost (expired, logged out, account used elsewhere) | stops with **exit 3** | `npm run login -- medilib_cookies.json` with fresh cookies, rerun |
| A single page keeps failing | skipped after 3 attempts (`max_attempts`) | later: `npm run crawl -- --retry-failed`; details: `npm run status -- --errors` |
| You start a second crawler on the same folder | refuses (lock file `data/.lock`) | use one crawler per data folder |

Exit codes: 0 done · 2 bad settings · 3 login lost · 4 blocked · 5 no connection · 130 stopped by you.

## 5. Merge everyone's data

Each person sends their `data/` folder (zip it; `raw/` and `ledger.jsonl` are what matter; `parsed/`
can be rebuilt). One person merges:

```bash
npm run merge -- ../from_sara/data ../from_reza/data        # into your own data/
npm run merge -- --into merged data ../from_sara/data       # or into a new folder
```

Merging is safe to repeat, keeps one copy of pages captured twice (the newest), and records who
captured each page. Tip: merging a friend's folder into yours before you crawl makes your crawler skip
the graphics they already have.

## 6. Parse and export for RAG

```bash
npm run parse                        # raw → data/parsed/*.json (+ images in data/assets/)
npm run parse -- 392 58346 --force   # selected pages again
npm run export                       # parsed → data/rag/documents.jsonl + chunks.jsonl
```

Add `--data-dir merged` to either when you merged into another folder.

### `data/parsed/<id>.json` (complete page, schema_version 2)

| field | content |
|---|---|
| `kind` | `topic`, `drug`, `patient`, `calculator`, `graphic` |
| `title`, `url`, `version`, `topic_last_updated`, `literature_review_current_through`, `fetched_at`, `crawler` | metadata |
| `contributors` | authors, section editors, deputy editors |
| `categories` | map paths, e.g. `["Allergy and Immunology", "Anaphylaxis"]` |
| `sections[]` | heading tree: `id` (page anchor), `title`, `level`, `path`, `blocks[]` |
| `blocks[]` | `paragraph` / `list_item` (`indent`) / `table` / `heading`; each has `text`, `markdown`, `links[]` (typed: drug, topic, graphic, section, external, grade; with character offsets and `target_id`), `citations[]` (reference numbers, ranges like `[1-3]` expanded), `grades[]` |
| `references[]` | `n`, `citation`, `title`, `authors`, `source`, `pmid`, `url`, `affiliation` |
| `graphics[]`, `related_topics[]` | what the page links to (with labels such as "table 1") |
| `figures[]` (graphics) | `title`, `blocks` (tables as Markdown), `images[]` (files in `data/assets/`), `legend`, `footnotes`, `source`, `version`; `parent` = the page it was found on |
| `inputs`, `notes`, `equations` (calculators) | calculator definition |
| `outline`, `whats_new`, `disclaimer`, `brand_names` | when present |
| `markdown`, `plain_text`, `stats` | whole page |

### `data/rag/chunks.jsonl` (ready to embed)

One JSON object per chunk: `chunk_id` (`<page>#<section anchor>#<n>`, stable across re-exports),
`text` (starts with the breadcrumb `Title > Section > Subsection`; link URLs removed),
`doc_id`, `title`, `section_path`, `section_anchor`, `kind`, `url`, `version`, dates, `categories`,
`specialties`, `citations` (number, citation text, PMID), `graphics` (id, label, title), `links`
(linked topics/drugs), `tokens_est`. Chunks never cross a section; long tables are split by rows with
the header repeated (`--target-tokens 450 --max-tokens 800` by default). Every graphic is its own chunk
with `used_in` (the topics that show it). Image-only graphics have `needs_image_text: true` and
`images`: extract their text with OCR or a vision model before indexing.
`documents.jsonl` holds each page's metadata, references and outline for showing sources.

## Keeping up to date

```bash
npm run map                                       # new map; old one archived + diff in map_history/
npm run crawl                                     # new pages in your selection are captured
npm run crawl -- --refresh-older-than-days 90     # re-capture old pages (old versions kept in raw/history/)
```

## Legacy data

`anaphylaxis_pilot_articles.json` and `first_20_articles/` come from the first crawler version
(text only, no graphics, no raw HTML). They are superseded by `data/`.
