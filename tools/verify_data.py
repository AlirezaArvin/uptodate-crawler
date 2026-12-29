#!/usr/bin/env python3
"""Health check of captured pages (offline: never touches the network).

For every page the ledger lists as captured it checks that:
  * the raw file exists, unzips, is valid JSON, and matches the ledger (id, sha256)
  * the page is complete for its kind:
      topic / patient / drug: title, version, body text, outline sections present
      topic: reference list present and matching the structured references
      graphic: at least one figure with text or an image; no image that failed to download
      calculator: inputs present
  * every graphic the page links to is captured too
  * the parser can read it, and (word by word) keeps >= 98% of the visible source text

    npm run verify                 report only
    npm run verify -- --fix        also mark broken pages so the next crawl captures them again
    npm run verify -- --data-dir D
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from bs4 import BeautifulSoup  # noqa: E402

import parse_pages  # noqa: E402

# Letters only: "FEV<sub>1</sub>" is "FEV 1" in the source and "FEV1" in the parsed text.
WORD = re.compile(r"[A-Za-z][A-Za-z'-]{2,}")
# Labels of the page frame that the parser stores as structured fields, not as text.
FRAME_WORDS = {
    "outline", "graphics", "related", "topics", "topic", "version", "author", "authors", "editor", "editors",
    "section", "deputy", "literature", "review", "current", "through", "this", "last", "updated", "contributor",
    "disclosures", "all", "rights", "reserved", "written", "doctors", "please", "read", "disclaimer", "end", "page",
    "numeric", "inputs", "input", "only", "digits", "single", "decimal", "point", "acceptable", "attempted", "may",
    "are", "result", "other", "the", "and", "for", "with",
}


def load_ledger(path: Path):
    ok = {}
    if not path.exists():
        return ok
    for line in path.open(encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        pid = str(e.get("id"))
        if e.get("status") == "ok":
            ok[pid] = e
        elif e.get("status") == "invalid":
            ok.pop(pid, None)
    return ok


def strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, dict):
        for k, x in v.items():
            if k not in ("markdown", "plain_text"):
                yield from strings(x)
    elif isinstance(v, list):
        for x in v:
            yield from strings(x)


def coverage(page: dict, doc: dict) -> tuple[float, list[str]]:
    soup = BeautifulSoup(page["html"], "lxml")
    for t in soup(["script", "style", "noscript", "button", "select", "option"]):
        t.decompose()
    # Sub/superscripts are part of their word ("P<sub>atm</sub>" -> "Patm"), as in the parser.
    # Inline formatting is part of its word too ("<strong>F</strong>ermentable").
    for t in soup.find_all(["sub", "sup", "strong", "b", "em", "i", "u", "span", "a"]):
        t.unwrap()
    soup.smooth()
    # Identical text repeated in the page (e.g. a figure title shown twice) is counted once.
    unique = dict.fromkeys(s for s in soup.stripped_strings)
    src = Counter(w.lower() for s in unique for w in WORD.findall(s))
    got = Counter(w.lower() for s in strings(doc) for w in WORD.findall(s))
    missing = {w: c - got[w] for w, c in src.items() if c > got[w] and w not in FRAME_WORDS}
    total = sum(src.values()) or 1
    return 1 - sum(missing.values()) / total, sorted(missing, key=missing.get, reverse=True)[:8]


def check(pid: str, rec: dict, data: Path, ok: dict, tmp_assets: Path) -> list[str]:
    problems: list[str] = []
    f = data / rec.get("file", f"raw/{pid}.json.gz")
    if not f.exists() or f.stat().st_size < 100:
        return ["raw file missing or empty"]
    try:
        page = json.loads(gzip.decompress(f.read_bytes()))
    except Exception as exc:  # noqa: BLE001
        return [f"raw file unreadable ({type(exc).__name__})"]
    if str(page.get("id")) != pid:
        problems.append(f"file belongs to page {page.get('id')}")
    html = page.get("html") or ""
    if not html:
        return problems + ["no HTML in the capture"]
    if rec.get("sha256") and hashlib.sha256(html.encode()).hexdigest() != rec["sha256"]:
        problems.append("content differs from the ledger checksum")

    kind = page.get("kind")
    soup = BeautifulSoup(html, "lxml")
    if kind in ("topic", "patient", "drug"):
        body = soup.find(id="topicText")
        text_len = len(body.get_text(" ", strip=True)) if body else 0
        if text_len < 150:
            problems.append(f"body text too short ({text_len} chars)")
        if not page.get("title"):
            problems.append("no title")
        if not page.get("version"):
            problems.append("no version line")
        if kind == "topic":
            ol = soup.find(id="reference")
            n_list = len(ol.find_all("li", recursive=False)) if ol else 0
            n_struct = len(page["references"]) if isinstance(page.get("references"), list) else 0
            if body and body.select('a[href^="#rid"]') and not (n_list or n_struct):
                problems.append("cites references but the reference list is missing")
            if n_struct and not n_list:
                problems.append("structured references but no reference list")
    elif kind == "graphic":
        figs = soup.select(".graphic .figure")
        if not figs:
            problems.append("no figure in the graphic")
        has_img = bool(soup.select(".graphic img[src^='data:']"))
        has_text = len(soup.select_one(".graphic").get_text(" ", strip=True)) > 5 if soup.select_one(".graphic") else False
        if not (has_img or has_text):
            problems.append("graphic has neither text nor image")
        if page.get("images_missing"):
            problems.append(f"{page['images_missing']} image(s) failed to download")
        remote = [i for i in soup.select(".graphic img") if not (i.get("src") or "").startswith("data:")]
        if remote:
            problems.append(f"{len(remote)} image(s) not embedded")
    elif kind == "calculator":
        if not soup.find(["input", "select"]):
            problems.append("calculator without inputs")

    missing_g = [str(g) for g in (rec.get("links") or {}).get("graphics", []) if str(g) not in ok]
    if missing_g:
        problems.append(f"{len(missing_g)} linked graphic(s) not captured yet: {', '.join(missing_g[:5])}")

    try:
        doc = parse_pages.parse_payload(page, tmp_assets, "../assets", None)
    except Exception as exc:  # noqa: BLE001
        return problems + [f"parser failed: {type(exc).__name__}: {exc}"]
    if kind != "calculator":
        cov, words = coverage(page, doc)
        if cov < 0.98:
            problems.append(f"parser keeps only {cov:.1%} of the words (missing e.g. {', '.join(words)})")
    norm = lambda t: re.sub(r"[^a-z0-9]", "", (t or "").lower())  # noqa: E731
    wrong = [r["n"] for r in doc.get("references", []) if r.get("title") and norm(r["title"])[:30] not in norm(r["citation"])]
    if wrong:
        problems.append(f"references with details of another reference: {wrong[:8]}")
    if kind in ("topic", "patient", "drug") and not doc.get("sections"):
        problems.append("parser found no sections")
    return problems


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data-dir", default="data")
    ap.add_argument("--fix", action="store_true", help="mark broken captures as invalid so they are captured again")
    args = ap.parse_args(argv)
    data = Path(args.data_dir)
    ledger = data / "ledger.jsonl"
    ok = load_ledger(ledger)
    if not ok:
        print(f"No captured pages in {data}.")
        return 0
    tmp_assets = data / ".verify_assets"
    kinds = Counter(r.get("kind") for r in ok.values())
    print(f"Checking {len(ok)} captured pages ({dict(kinds)}) ...")

    broken: dict[str, list[str]] = {}
    pending_graphics: dict[str, list[str]] = {}
    for pid, rec in sorted(ok.items()):
        problems = check(pid, rec, data, ok, tmp_assets)
        # Missing linked graphics are not a fault of the page itself: the next crawl fetches them.
        own = [p for p in problems if "linked graphic" not in p]
        if own:
            broken[pid] = own
        elif problems:
            pending_graphics[pid] = problems
    for p in tmp_assets.glob("*"):
        p.unlink()
    if tmp_assets.exists():
        tmp_assets.rmdir()

    print(f"\nHealthy and complete: {len(ok) - len(broken) - len(pending_graphics)}")
    if pending_graphics:
        n = sum(int(p.split()[0]) for v in pending_graphics.values() for p in v)
        print(f"Complete, but some of their graphics not captured yet: {len(pending_graphics)} pages ({n} graphics; the next crawl fetches them first)")
    if broken:
        print(f"Broken or incomplete: {len(broken)}")
        for pid, problems in broken.items():
            print(f"  {pid} [{ok[pid].get('kind')}] {ok[pid].get('title', '')[:60]}: {'; '.join(problems)}")
        if args.fix:
            now = datetime.now(timezone.utc).isoformat()
            with ledger.open("a", encoding="utf-8") as fh:
                for pid, problems in broken.items():
                    fh.write(json.dumps({"status": "invalid", "id": pid, "reason": "; ".join(problems), "at": now}) + "\n")
            print(f"Marked {len(broken)} pages to be captured again by the next `npm run crawl`.")
        else:
            print("Run `npm run verify -- --fix` to have the next crawl capture them again.")
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main())
