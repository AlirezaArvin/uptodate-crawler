# MediLib UpToDate crawler

Private research project: capture UpToDate pages from medilib.ir with a logged-in
browser, then turn them into structured JSON for a RAG (retrieval-augmented) system.

```
crawl_map.mjs   →  uptodate_directory_graph.json   (public directory tree = "the map")
crawl.mjs       →  data/raw/<id>.json.gz + data/ledger.jsonl   (raw page capture)
parse_pages.py  →  data/parsed/<id>.json + data/assets/*       (offline, re-runnable)
```

> **Status (2026-12-01):** crawling runs from a laptop in Iran, because ArvanCloud blocks the
> project server. See [docs/SERVER_CRAWL_FINDINGS_AND_LOCAL_DECISION.md](docs/SERVER_CRAWL_FINDINGS_AND_LOCAL_DECISION.md).

Crawling stores the **raw page HTML** and never interprets it; all interpretation
happens in `parse_pages.py`. A parsing mistake is fixed by re-running the parser,
never by crawling again.

## Setup (Ubuntu server)

```bash
npm install
npx playwright install chromium          # browser used by the crawler
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

## Login (once; the session lasts months)

MediLib login needs a phone number, a Google reCAPTCHA and an SMS code, so a person
logs in on their own PC and the session is moved to the server:

1. On your PC, log in to medilib.ir and open any UpToDate article.
2. With the **Cookie-Editor** browser extension: Export → JSON → save as `medilib_cookies.json`.
3. Copy it to the server project folder (`scp medilib_cookies.json user@server:~/uptodate-crawler/`).
4. `node tools/import_cookies.mjs medilib_cookies.json` – verifies article access and deletes the file.

Do not press "log out" on the PC afterwards. `.medilib-browser-profile/` now holds the
session: treat it like a password (it is git-ignored).
`tools/remote_login.mjs` (log in through a relayed browser view) exists as a fallback,
but reCAPTCHA usually refuses automated browsers on data-centre IPs.

## Crawl

```bash
node crawl.mjs --directory-id 683                 # one map directory (Anaphylaxis) + its graphics
node crawl.mjs --scope clinical --specialty "Cardiovascular Medicine"
node crawl.mjs --scope clinical                   # all clinical topics, specialty by specialty
node crawl.mjs --scope all                        # clinical → whatsnew → patient → calculators → drugs
node crawl.mjs --scope discovered                 # pages linked from captured pages but absent from the map
node crawl.mjs --scope clinical --list-targets    # show the plan only
```

* Each page's graphics (tables, figures, algorithms, pictures) are captured right after it.
* One page at a time, 2 s pause (`--delay-ms`), third-party requests (analytics, fonts) blocked.
* Resumable: rerun the same command; captured pages are skipped (from `data/ledger.jsonl`).
* Safe stops: Ctrl+C finishes the current page. The crawler exits by itself when the login
  is lost (exit 3) or after 5 failures in a row (exit 4), with growing back-off on HTTP
  403/429/5xx and on ArvanCloud check pages that do not clear.
* Long runs: use `tmux` or `nohup … &` so they survive SSH disconnects.

## Keeping up to date

```bash
node crawl_map.mjs                                # new map; old one archived + diff in map_history/
node crawl.mjs --scope all                        # new pages in the map are captured automatically
node crawl.mjs --scope all --refresh-older-than-days 90   # re-capture old pages
```

Re-captured pages whose content changed keep the old version in `data/raw/history/`.

## Parse

```bash
.venv/bin/python parse_pages.py                   # all new/changed raw pages
.venv/bin/python parse_pages.py 392 58346 --force # selected pages
```

`data/parsed/<id>.json` (schema_version 2) contains, per page:

| field | content |
|---|---|
| `kind` | `topic`, `drug`, `patient`, `calculator`, `graphic` |
| `title`, `version`, `topic_last_updated`, `literature_review_current_through`, `fetched_at` | metadata |
| `contributors` | authors, section editors, deputy editors |
| `categories` | map paths, e.g. `["Allergy and Immunology", "Anaphylaxis"]` |
| `sections[]` | heading tree: `id` (page anchor), `title`, `level`, `path`, `blocks[]` |
| `blocks[]` | `paragraph` / `list_item` (`indent`) / `table` / `heading`; each has `text`, `markdown`, `links[]` (typed: drug, topic, graphic, section, external, grade; with character offsets and `target_id`), `citations[]` (reference numbers), `grades[]` |
| `references[]` | `n`, `citation`, `title`, `authors`, `source`, `pmid`, `url`, `affiliation` |
| `graphics[]`, `related_topics[]` | what the page links to (with labels such as "table 1") |
| `figures[]` (graphics) | `title`, `blocks` (tables as Markdown), `images[]` (files in `data/assets/`), `legend`, `footnotes`, `source`, `version` |
| `inputs`, `notes`, `equations` (calculators) | calculator definition |
| `outline`, `whats_new`, `disclaimer`, `brand_names` | when present |
| `markdown`, `plain_text`, `stats` | whole page, ready for chunking/indexing |

## Legacy data

`anaphylaxis_pilot_articles.json` and `first_20_articles/` come from the first crawler
version (text only, no graphics, no raw HTML). They are superseded by `data/`.
