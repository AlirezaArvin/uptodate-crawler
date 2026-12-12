# Crawling from the server: findings, and the decision to crawl from a local laptop in Iran

Written 2026-12-01, at the end of a working session on the Ubuntu server in Germany
(`185.204.171.201`). Read this together with `README.md` before continuing.

## TL;DR

* The code is ready: new capture crawler (`crawl.mjs`), browser-based map crawler
  (`crawl_map.mjs`), and offline parser (`parse_pages.py`), all tested.
* **Login works from the server**, and parsing works anywhere.
* **Crawling from the German server does not work:** after about 4 page loads, ArvanCloud
  (MediLib's CDN and DDoS protection) stops answering the server's IP for about 15 minutes.
  It does this twice in a row, for *all* ArvanCloud-hosted sites.
* Asking MediLib to allowlist the server IP is not possible.
* **Decision: run the crawl on the project owner's laptop in Iran** (earlier runs from there
  captured 40 articles without problems), then move `data/` wherever parsing and RAG happen.

## What was found on the server

### 1. ArvanCloud check page (solved)

Every plain HTTP request to medilib.ir (curl, Node `fetch`) gets a 6 KB ArvanCloud JavaScript
check page ("Transferring to the website…"), with **HTTP 200**, instead of the real page. A real
browser (Playwright Chromium) solves it automatically in about 2–3 s. It comes back now and then,
because its cookies (`__arcsjs`, `__arcsjsc`) only last 100 s.

What this broke in the old code:

* The old map crawler used `fetch`. It would have saved every directory as empty, *with no error*.
* Both old `robots.txt` checks "passed" because they read the check page, which contains no rules.

Fix: all network access now goes through the browser. `lib/medilib.mjs → openPage()` waits until
the check page has cleared, and `verifyRobots()` reads the real `robots.txt` (and fails loudly if
it gets HTML).

### 2. Full text needs login; login needs a person (solved)

* Logged out, every article redirects to `/uptodate/NoAccess` (the "buy a package" page).
  Directory pages are public.
* Login at `https://medilib.ir/login`: phone number, then **Google reCAPTCHA v2**, then **SMS code**.
* The reCAPTCHA did not respond in the server's automated browser (data-centre IP). We did not try
  to get around it.
* What worked: log in on a normal PC browser, export the cookies with the **Cookie-Editor**
  extension, then run `node tools/import_cookies.mjs medilib_cookies.json`. It loads the session
  into the crawler profile, verifies a full article, and deletes the cookie file.
* The session cookies are `authToken` (valid about **1 year**), `medilib_session` (about 8 days,
  renewed by use) and `XSRF-TOKEN`. Don't log out in the PC browser after exporting.

### 3. ArvanCloud blocks the server IP (the blocker)

Two crawl attempts (`node crawl.mjs --directory-id 683`, 5 s per page):

| Run | Captured | Then |
|---|---|---|
| 18:01 UTC | 2 pages (`13529`, `134572`) | every request timed out |
| 18:16 UTC | 3 pages (`13529`, `134572`, `59584`) at 18:16:18 / :23 / :28 | from 18:17 every request timed out (`net::ERR_CONNECTION_TIMED_OUT`) |

Evidence that this is an IP block at ArvanCloud and not a site outage:

* TCP to `185.143.233.64` / `185.143.234.64` (medilib.ir) on ports 80/443 had **no answer at all**,
  and ping was lost 100%.
* Other ArvanCloud-hosted sites (isna.ir, irna.ir, snapp.ir, arvancloud.ir) were unreachable from
  the server at the same time. Other Iranian sites (digikala.com, tehran.ir) worked.
* Reachability came back after about 15 minutes, and the block started again after about 4 page loads.
* In the earlier session, the owner's Windows laptop in Iran crawled 40 articles at about 6 s per
  page with no blocks (see `first_20_articles/manifest.json`).

We did not try proxies, IP rotation or browser-fingerprint tricks, and should not.

### Options considered

1. Ask MediLib to allowlist the server IP in ArvanCloud. **Not possible.**
2. **Crawl from a machine in Iran (the owner's laptop).** **Chosen.**
3. Crawl very slowly from the server (30–60 s per page). That would take weeks for about 60k
   pages, and each block risks a longer ban. Rejected.

## What was built (all tested on the server)

| File | Purpose |
|---|---|
| `lib/medilib.mjs` | Browser launch with the persistent profile, `openPage()` (waits out the check page; sorts outcomes into `AuthError` / `BlockedError` / `NetworkError` / `NotFoundError` / `ChallengeError`), `verifyRobots()`, `siteReachable()`, atomic writes |
| `crawl.mjs` | Capture crawler: raw `.uptodate2` HTML plus the `window.topicReferences` JSON, saved to `data/raw/<id>.json.gz`; append-only `data/ledger.jsonl`; graphics captured right after their page; scopes in order |
| `crawl_map.mjs` | Directory-map crawler through the browser; archives the old map and writes a diff to `map_history/` |
| `parse_pages.py` | Offline parser, raw to `data/parsed/<id>.json` (schema v2) plus `data/assets/` images |
| `tools/import_cookies.mjs` | Import a browser-exported login session and verify it |
| `tools/remote_login.mjs` | Fallback login through a relayed browser view (reCAPTCHA failed on the server) |
| `tools/snapshot.mjs` | Debug helper: save full rendered pages and screenshots |

Removed: `crawl_uptodate_articles.mjs`, `crawl_uptodate_directory_graph.mjs` (still in git history).

### Bugs of the old crawler that are fixed

* References were read from `#references li`. Today the structured data is in
  `window.topicReferences` (authors, source, PMID URL, affiliation), merged with `ol#reference`.
* Only `<p>` text was kept: graphics, drug pages and calculators were lost. Raw HTML is now kept,
  and every page type has a parser.
* Link positions, citations and grades were lost. They are now typed links with character
  offsets; `[1-3]` citations are linked to references; grades are kept.
* Date parsing left junk (`"Oct 2026. |"`). Fixed.
* A rigid target list meant any map change broke resuming. Now the ledger decides; new pages in a
  new map are simply added.
* A lost login or a block made the crawler burn through every remaining page. Now it stops: login
  lost gives exit 3; 5 failures in a row gives exit 4; on network outages it pauses and retries
  (5 min, then doubling, up to 1 h; gives up after 4 h, exit 5); it backs off on HTTP 403/429/5xx.

### Page types (from saved samples)

| Type | Count in map | Layout notes |
|---|---|---|
| Clinical topics (incl. "Society guideline links") | 10,529 | `#topicText` = flat `<p>`; headings `p.headingAnchor > span[role=heading][aria-level]` (class h1–h4); bullets `p.bulletIndent1–3`; links typed by class (`drug`, `medical_review/basics/patient/society_guidelines`, `graphic_table/figure/algorithm/picture`, `grade`, `local`, `external`); citations `a[href='#rid"N"']` |
| Drug monographs (Lexicomp) | 7,387 | `div.drugH1Div > h2.drugH1` sections, collapsible subsections, lists |
| Patient education | 3,189 | like topics, plus `#disclaimer`, `#topicRetrievedDate` |
| Calculators | 244 | form inputs, `#calc_notes`, `#calc_equation`, `#calc_tables` |
| What's new / Practice changing | 28 | like topics |
| Graphics | ~6 per topic (est. 30–60k) | `.graphic .figure`: `.ttl`, `.cntnt` (HTML table **or base64 image inline**), `.graphic_lgnd`, `.graphic_footnotes`, `.graphic_reference`, `#graphicVersion`; combined ids like `139914,139915` exist |

Every specialty page links to the Drug Information and Patient Education trees. `crawl.mjs`
therefore leaves those trees out of the clinical scope (`RESERVED_ROOTS`).

### Parser validation (10 sample pages, all types)

* Word-level comparison with the source: effectively lossless (only superscripts join their word,
  e.g. `5th`).
* 0 wrong link offsets (220 links in topic 392); 169 citations; 108 references with PMIDs.
* Section tree with anchors and heading paths; up to 7 map category paths per topic.

### Measured speed

About 3.5 s per page load, plus the pause (`--delay-ms`, default 5 s). Roughly 21k articles plus
an estimated 30–60k graphics means about **5–8 days of continuous crawling** at the default pace.

## How to continue on the laptop (Windows, in Iran)

```powershell
git pull
npm install
npx playwright install chromium
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

**Login** (once): log in to medilib.ir in your normal browser, export the cookies with
Cookie-Editor (Export → JSON) to `medilib_cookies.json` in the project folder, then:

```powershell
node tools\import_cookies.mjs medilib_cookies.json
```

**Test** (about 20 topics plus about 100 graphics, 10–15 min), then check and parse:

```powershell
node crawl.mjs --directory-id 683
python parse_pages.py
```

Check that `data\ledger.jsonl` has no `error`/`network` lines, and look at a few
`data\parsed\*.json` files (e.g. `392.json`, a graphic, `data\assets\` images).

**Then crawl in order** (resumable: rerun the same command after any stop):

```powershell
node crawl.mjs --scope clinical --specialty "Allergy and Immunology"
node crawl.mjs --scope clinical            # all specialties, in map order
node crawl.mjs --scope all                 # then whatsnew, patient, calculators, drugs
node crawl.mjs --scope discovered          # pages linked but missing from the map
```

Laptop tips: keep it plugged in and stop it from sleeping during long runs; Ctrl+C stops safely.
If you see exit code 3, re-import fresh cookies. If you see exit code 4 or 5, wait, then rerun.
Watch the first hours for blocks even from Iran: if they appear, raise `--delay-ms`
(e.g. 10000).

## Open items / next steps

1. Run the Anaphylaxis test from the laptop and check the output (not done yet: the server
   was blocked).
2. Full crawl in order: clinical topics by specialty, then What's new, patient education,
   calculators, drug monographs, discovered pages.
3. Refresh the map with `node crawl_map.mjs` before the full crawl or monthly (about 1,600 pages);
   check the diff in `map_history/`.
4. RAG step (not built yet):
   * chunk export from `data/parsed/*.json`: section-aware, 300–800 tokens, prefixed with
     `Title > Section > Subsection`; graphics and "Summary and recommendations" as their own
     chunks; stable chunk IDs (`<id>#<anchor>#<n>`); metadata for filtering (kind, categories,
     dates, version);
   * algorithm, figure and picture graphics have their content **inside images** (`data/assets/`):
     extract the text with OCR or an AI vision model before indexing;
   * show the source title and its "last updated" date in answers.
5. Legacy data `anaphylaxis_pilot_articles.json` and `first_20_articles/` (old format) can be
   deleted once the new crawl covers them.
