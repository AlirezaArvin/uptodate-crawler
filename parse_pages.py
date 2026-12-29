#!/usr/bin/env python3
"""Offline parser: data/raw/<id>.json.gz (captured by crawl.mjs) -> data/parsed/<id>.json.

Every page keeps the full information of the source page, in a structure
suited to retrieval (RAG):

* metadata    - kind, title, version, dates, contributors, categories (map paths)
* sections    - heading tree; each block keeps text, markdown, inline links
                (with character offsets and typed targets), citations, grades
* references  - numbered, merged with structured data (authors, source, PMID)
* graphics    - graphics a page links to; graphic pages get their table/image,
                legend, footnotes, and source; images are written to data/assets
* markdown    - the whole page as Markdown, plain_text for search

Re-run any time: parsing never touches the network.

    .venv/bin/python parse_pages.py [--data-dir data] [--graph uptodate_directory_graph.json] [ids...]
"""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import re
import sys
from collections import defaultdict, deque
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from bs4 import BeautifulSoup, NavigableString, Tag

PARSER_VERSION = "1.4.3"
SHOW_RE = re.compile(r"/uptodate/show/(\d+(?:,\d+)*)/?$")
BLOCK_TAGS = {"p", "div", "li", "ul", "ol", "table", "h1", "h2", "h3", "h4", "h5", "h6", "dl", "dt", "dd", "section", "form", "blockquote", "pre"}
SKIP_TAGS = {"script", "style", "noscript", "button", "select", "option", "input", "textarea"}


def clean(text: str) -> str:
    text = text.replace("\u00a0", " ").replace("\u200b", "").replace("\ufeff", "")
    return re.sub(r"\s+", " ", text).strip()


def show_id(href: str | None):
    if not href:
        return None
    m = SHOW_RE.search(urlparse(href).path)
    if not m:
        return None
    return int(m.group(1)) if "," not in m.group(1) else m.group(1)


# --------------------------------------------------------------------------- inline text

class Inline:
    """Accumulates text + markdown + typed link spans for one block."""

    def __init__(self):
        self.text = ""
        self.md = ""
        self.links: list[dict] = []
        self.citations: list[int] = []
        self.grades: list[str] = []

    def add(self, text: str, md: str | None = None):
        if not text:
            return
        # collapse whitespace across node boundaries
        if self.text.endswith(" ") and text.startswith(" "):
            text = text.lstrip(" ")
            md = (md if md is not None else text).lstrip(" ")
        self.text += text
        self.md += md if md is not None else escape_md(text)

    def finish(self) -> dict:
        lead = len(self.text) - len(self.text.lstrip())
        text = self.text.strip()
        for link in self.links:
            link["start"] = max(0, link["start"] - lead)
            link["end"] = min(len(text), link["end"] - lead)
        block = {"text": text, "markdown": self.md.strip()}
        if self.links:
            block["links"] = self.links
        if self.citations:
            block["citations"] = sorted(set(self.citations))
        if self.grades:
            block["grades"] = self.grades
        return block


def escape_md(text: str) -> str:
    # Deliberately no Markdown escaping: the output is read by people and LLMs,
    # and clinical text is full of [1-3], HLA-B*5701, under_scores, etc.
    return text


def link_info(a: Tag) -> dict:
    href = a.get("href") or ""
    # MediLib wraps some outside links: javascript:appAction({... "url":"http://..."})
    m = re.match(r"javascript:appAction\((.*)\);?\s*$", href, re.S)
    if m:
        try:
            data = json.loads(m.group(1)).get("data") or [{}]
            href = data[0].get("url") or href
        except (ValueError, AttributeError, IndexError):
            pass
    if href.startswith("javascript:"):
        href = ""  # e.g. javascript:alert('بدون لینک') ("no link"): plain text
    classes = a.get("class") or []
    info: dict = {}
    if href.startswith('#rid"') or re.match(r"^#rid\d", href):
        info["type"] = "citation"
    elif "graphic" in classes:
        info["type"] = "graphic"
        sub = next((c.replace("graphic_", "") for c in classes if c.startswith("graphic_")), None)
        if sub:
            info["graphic_type"] = sub
    elif "drug" in classes:
        info["type"] = "drug"
    elif "medical" in classes:
        info["type"] = "topic"
        sub = next((c.replace("medical_", "") for c in classes if c.startswith("medical_")), None)
        if sub:
            info["topic_type"] = sub  # review | basics | patient | society_guidelines | ...
    elif "grade" in classes:
        info["type"] = "grade"
    elif "local" in classes:
        info["type"] = "section"
    elif "external" in classes or href.startswith("http"):
        info["type"] = "external"
    else:
        info["type"] = "other"
    target = show_id(href)
    if target is not None:
        info["target_id"] = target
    if info["type"] == "external":
        q = parse_qs(urlparse(href).query)
        info["url"] = q.get("target_url", [href])[0]
    elif href and not href.startswith("#"):
        info["url"] = href
    return info


def walk_inline(node, acc: Inline):
    for child in node.children:
        if isinstance(child, NavigableString):
            if child.__class__.__name__ in ("Comment", "Doctype"):
                continue
            acc.add(clean_keep_edges(str(child)))
            continue
        if not isinstance(child, Tag) or child.name in SKIP_TAGS:
            continue
        cls = child.get("class") or []
        if "glyph" in cls or "headingEndMark" in cls or "visuallyHidden" in cls:
            continue
        if child.name == "br":
            acc.add(" ", "  \n")
            continue
        if child.name == "img":
            continue
        if child.name == "a":
            info = link_info(child)
            sub = Inline()
            walk_inline(child, sub)
            text = sub.text
            if not text.strip():
                continue
            if info["type"] == "citation":
                acc.citations.extend(citation_numbers(text))
                acc.add(text)
                continue
            if info["type"] == "grade":
                acc.grades.append(clean(text))
            url = info.get("url") or (f"https://medilib.ir/uptodate/show/{info['target_id']}" if "target_id" in info else None)
            lead = text[: len(text) - len(text.lstrip())]
            trail = text[len(text.rstrip()):]
            core = text.strip()
            before = len(acc.text)
            acc.add(text, f"{lead}[{escape_md(core)}]({url}){trail}" if url else escape_md(text))
            added = acc.text[before:]
            start = before + len(added) - len(added.lstrip())
            acc.links.append({"text": core, "start": start, "end": start + len(core), **info})
            continue
        if child.name in ("strong", "b"):
            sub = Inline()
            walk_inline(child, sub)
            merge(acc, sub, "**")
            continue
        if child.name in ("em", "i"):
            sub = Inline()
            walk_inline(child, sub)
            merge(acc, sub, "*")
            continue
        if child.name == "sup":
            sub = Inline()
            walk_inline(child, sub)
            merge(acc, sub, "^", "^")
            continue
        if child.name == "sub":
            sub = Inline()
            walk_inline(child, sub)
            merge(acc, sub, "~", "~")
            continue
        walk_inline(child, acc)


def citation_numbers(text: str) -> list[int]:
    """'1-3,5' -> [1, 2, 3, 5] (ranges expanded; en dashes too)."""
    out: list[int] = []
    for a, b in re.findall(r"(\d+)(?:\s*[-\u2010-\u2015]\s*(\d+))?", text):
        lo, hi = int(a), int(b) if b else int(a)
        out.extend(range(lo, hi + 1) if 0 <= hi - lo <= 200 else (lo, hi))
    return out


def merge(acc: Inline, sub: Inline, mark: str, close: str | None = None):
    """Append formatted inline content (bold/italic/sup) and shift its link offsets."""
    close = mark if close is None else close
    core = sub.text.strip()
    if not core:
        acc.add(sub.text)
        return
    lead_len = len(sub.text) - len(sub.text.lstrip())
    if lead_len and acc.text and not acc.text.endswith(" "):
        acc.text += " "
        acc.md += " "
    shift = len(acc.text) - lead_len  # sub.text[lead_len] lands at len(acc.text)
    acc.text += core
    acc.md += f"{mark}{sub.md.strip()}{close}"
    if sub.text != sub.text.rstrip():
        acc.text += " "
        acc.md += " "
    for link in sub.links:
        link["start"] += shift
        link["end"] += shift
        acc.links.append(link)
    acc.citations.extend(sub.citations)
    acc.grades.extend(sub.grades)


def clean_keep_edges(text: str) -> str:
    text = text.replace("\u00a0", " ").replace("\u200b", "").replace("\ufeff", "")
    return re.sub(r"\s+", " ", text)


def inline_block(el: Tag) -> dict:
    acc = Inline()
    walk_inline(el, acc)
    return acc.finish()


# --------------------------------------------------------------------------- tables & generic blocks

CELL_BLOCK_TAGS = ["ul", "ol", "p", "div", "table", "br"]


def cell_content(cell: Tag) -> tuple[str, str]:
    """(markdown, text) of a table cell, keeping lists/paragraphs inside it apart."""
    if not cell.find(CELL_BLOCK_TAGS):
        b = inline_block(cell)
        return b["markdown"], b["text"]
    md_parts, text_parts = [], []
    for b in generic_blocks(cell):
        if b["type"] == "list_item":
            md_parts.append("• " + b["markdown"])
            text_parts.append("• " + b["text"])
        else:
            md_parts.append(b["markdown"].replace("\n", "<br>"))
            text_parts.append(b["text"])
    return "<br>".join(md_parts), " ".join(text_parts)


def table_to_grid(table: Tag, plain: bool = False) -> list[list[str]]:
    """Cells as Markdown (default) or as plain text (plain=True), with col/rowspans expanded."""
    rows: list[list[str]] = []
    spans: dict[tuple[int, int], str] = {}
    for r, tr in enumerate(table.find_all("tr")):
        row: list[str] = []
        c = 0
        for cell in tr.find_all(["td", "th"], recursive=False):
            while (r, c) in spans:
                row.append(spans.pop((r, c)))
                c += 1
            md, txt = cell_content(cell)
            text = clean(txt) if plain else md.replace("|", "\\|").replace("\n", " ")
            colspan = int(cell.get("colspan", 1) or 1)
            rowspan = int(cell.get("rowspan", 1) or 1)
            for k in range(colspan):
                row.append(text if k == 0 else "")
                for rr in range(1, rowspan):
                    spans[(r + rr, c)] = ""
                c += 1
        while (r, c) in spans:
            row.append(spans.pop((r, c)))
            c += 1
        rows.append(row)
    return rows


def table_block(table: Tag) -> dict:
    grid = table_to_grid(table)
    width = max((len(r) for r in grid), default=0)
    plain_lines = [" | ".join(x for x in r if x) for r in table_to_grid(table, plain=True)]
    if width <= 1:
        # UpToDate often uses one-column tables as formatted lists.
        lines = []
        for tr in table.find_all("tr"):
            cell = tr.find(["td", "th"])
            if not cell:
                continue
            md = cell_content(cell)[0].replace("<br>", "  \n")
            if not md:
                continue
            cls = " ".join(cell.get("class") or [])
            indent = re.search(r"indent(\d)", cls)
            if "subtitle" in cls or cell.name == "th":
                lines.append(f"\n**{md.strip('*')}**")
            elif indent:
                lines.append("  " * (int(indent.group(1)) - 1) + f"- {md}")
            else:
                lines.append(md)
        markdown = "\n".join(lines).strip()
    else:
        grid = [r + [""] * (width - len(r)) for r in grid]
        header, body = grid[0], grid[1:]
        markdown = "\n".join(
            ["| " + " | ".join(header) + " |", "|" + "---|" * width] + ["| " + " | ".join(r) + " |" for r in body]
        )
    links, citations = [], []
    for cell in table.find_all(["td", "th"]):
        b = inline_block(cell)
        links += [{k: v for k, v in l.items() if k not in ("start", "end")} for l in b.get("links", [])]
        citations += b.get("citations", [])
    out = {"type": "table", "text": "\n".join(l for l in plain_lines if l), "markdown": markdown, "columns": width, "rows": len(grid)}
    if links:
        out["links"] = links
    if citations:
        out["citations"] = sorted(set(citations))
    return out


def generic_blocks(el: Tag, depth: int = 0) -> list[dict]:
    """Turn arbitrary HTML into blocks: headings, paragraphs, list items, tables."""
    blocks: list[dict] = []
    pending = Inline()

    def flush():
        nonlocal pending
        b = pending.finish()
        if b["text"]:
            blocks.append({"type": "paragraph", **b})
        pending = Inline()

    for child in el.children:
        if isinstance(child, NavigableString):
            pending.add(clean_keep_edges(str(child)))
            continue
        if not isinstance(child, Tag) or child.name in SKIP_TAGS:
            continue
        cls = child.get("class") or []
        if "visuallyHidden" in cls:
            continue
        if child.name not in BLOCK_TAGS and not child.find(list(BLOCK_TAGS)):
            walk_inline(BeautifulSoup(f"<x>{child}</x>", "lxml").x, pending)
            continue
        flush()
        if child.name == "table":
            blocks.append(table_block(child))
        elif child.name in ("h1", "h2", "h3", "h4", "h5", "h6") or "collapsible-title" in cls or "collapsible-indication-title" in cls:
            b = inline_block(child)
            if b["text"]:
                level = int(child.name[1]) if child.name.startswith("h") else 3 + depth
                blocks.append({"type": "heading", "level": level, **b})
        elif child.name in ("ul", "ol"):
            for i, li in enumerate(child.find_all("li", recursive=False), 1):
                nested = [c for c in li.children if isinstance(c, Tag) and c.name in ("ul", "ol", "table", "p", "div")]
                if nested:
                    head = Inline()
                    for c in li.children:
                        if isinstance(c, Tag) and c in nested:
                            break
                        if isinstance(c, NavigableString):
                            head.add(clean_keep_edges(str(c)))
                        elif isinstance(c, Tag):
                            walk_inline(BeautifulSoup(f"<x>{c}</x>", "lxml").x, head)
                    hb = head.finish()
                    if hb["text"]:
                        blocks.append({"type": "list_item", "indent": depth + 1, "ordered": child.name == "ol", **hb})
                    for sub in generic_blocks(BeautifulSoup(f"<x>{''.join(str(n) for n in nested)}</x>", "lxml").x, depth + 1):
                        blocks.append(sub)
                else:
                    b = inline_block(li)
                    if b["text"]:
                        blocks.append({"type": "list_item", "indent": depth + 1, "ordered": child.name == "ol", **b})
        elif child.name == "p":
            b = inline_block(child)
            if b["text"]:
                m = re.search(r"bulletIndent(\d)", " ".join(cls))
                blocks.append({"type": "list_item", "indent": int(m.group(1))} | b if m else {"type": "paragraph", **b})
        else:
            blocks.extend(generic_blocks(child, depth))
    flush()
    return blocks


# --------------------------------------------------------------------------- sections

def build_sections(blocks: list[dict], default_title: str | None = None) -> list[dict]:
    sections: list[dict] = []
    stack: list[tuple[int, str]] = []
    current = {"id": None, "title": default_title, "level": 1, "path": [default_title] if default_title else [], "blocks": []}
    for b in blocks:
        if b["type"] == "heading":
            if current["blocks"] or current["title"] != default_title or sections:
                sections.append(current)
            level = b["level"]
            while stack and stack[-1][0] >= level:
                stack.pop()
            stack.append((level, b["text"]))
            current = {"id": b.get("anchor"), "title": b["text"], "level": level, "path": [t for _, t in stack], "blocks": []}
            if b.get("tail"):
                current["blocks"].append(b["tail"])
        else:
            current["blocks"].append(b)
    sections.append(current)
    return [s for s in sections if s["blocks"] or s["title"]]


def topic_blocks(topic_text: Tag) -> list[dict]:
    """UpToDate topic bodies: a flat run of <p>, headings are p.headingAnchor."""
    blocks: list[dict] = []
    for el in topic_text.children:
        if not isinstance(el, Tag) or el.name in SKIP_TAGS:
            continue
        cls = el.get("class") or []
        heading = el.find(attrs={"role": "heading"}) if el.name == "p" else None
        if heading is not None or "headingAnchor" in cls:
            span = heading or el
            title = clean(span.get_text(" "))
            level_attr = span.get("aria-level")
            level = int(level_attr) if level_attr and level_attr.isdigit() else 2
            # run-in heading: "Title — body text" inside the same <p>
            tail_el = BeautifulSoup(str(el), "lxml").p
            for drop in tail_el.find_all(attrs={"role": "heading"}):
                drop.decompose()
            for drop in tail_el.select(".headingEndMark"):
                drop.decompose()
            tail = inline_block(tail_el)
            block = {"type": "heading", "level": level, "text": title, "markdown": escape_md(title), "anchor": el.get("id")}
            if tail["text"]:
                block["tail"] = {"type": "paragraph", **tail}
            blocks.append(block)
        elif el.name == "p":
            b = inline_block(el)
            if not b["text"]:
                continue
            m = re.search(r"bulletIndent(\d)", " ".join(cls))
            blocks.append({"type": "list_item", "indent": int(m.group(1)), **b} if m else {"type": "paragraph", **b})
        else:
            blocks.extend(generic_blocks(el))
    return blocks


def resolve_section_links(sections: list[dict]):
    """'local' links name another section of the same page: attach its anchor."""
    by_title = {clean(s["title"] or "").lower(): s["id"] for s in sections if s.get("title")}
    for s in sections:
        for b in s["blocks"]:
            for link in b.get("links", []):
                if link["type"] == "section":
                    key = link["text"].strip("'\"‘’“” ").lower()
                    if key in by_title:
                        link["target_anchor"] = by_title[key]


# --------------------------------------------------------------------------- page kinds

def parse_contributors(root: Tag) -> dict:
    out: dict[str, list[str]] = {}
    dl = root.find(id="topicContributors") or root.find(id="contributorsSectionWeb")
    if not dl:
        return out
    for dt in dl.find_all("dt"):
        key = re.sub(r"[^a-z0-9]+", "_", clean(dt.get_text(" ")).rstrip(":").lower()).strip("_")
        names = []
        sib = dt.find_next_sibling()
        while sib is not None and sib.name == "dd":
            anchors = [clean(a.get_text(" ")) for a in sib.find_all("a")]
            names += [n for n in anchors if n] or ([clean(sib.get_text(" "))] if clean(sib.get_text(" ")) else [])
            sib = sib.find_next_sibling()
        if key and names:
            out[key] = list(dict.fromkeys(names))
    return out


def parse_dates(root: Tag) -> dict:
    out = {}
    lit = root.find(id="literatureReviewDate")
    if lit:
        text = clean(lit.get_text(" "))
        m = re.search(r"Literature review current through:\s*(.+?)\s*\.?\s*(?:\||This topic|$)", text, re.I)
        if m:
            out["literature_review_current_through"] = m.group(1).strip(" .|")
        m = re.search(r"This topic last updated:\s*(.+?)\.?\s*$", text, re.I)
        if m:
            out["topic_last_updated"] = m.group(1).strip(" .|")
    retrieved = root.find(id="topicRetrievedDate")
    if retrieved and clean(retrieved.get_text(" ")):
        out["retrieved"] = clean(retrieved.get_text(" "))
    return out


def _norm(text: str | None) -> str:
    return re.sub(r"[^a-z0-9]", "", (text or "").lower())


def parse_references(root: Tag, structured) -> list[dict]:
    """Numbered reference list, merged with the page's structured data (window.topicReferences).

    The structured list is matched to each reference by its citation text, not by position:
    MediLib leaves out some non-PubMed references (books, websites, personal communications)
    and, for others, repeats the previous reference's PMID/authors/title. Details are only
    taken when their title really belongs to that reference.
    """
    ol = root.find(id="reference") or (root.find(id="references").find("ol") if root.find(id="references") else None)
    lis = ol.find_all("li", recursive=False) if ol else []
    structured = [x for x in structured if isinstance(x, dict)] if isinstance(structured, list) else []
    keys = [_norm(x.get("description"))[:60] for x in structured]
    items, cursor = [], 0
    for i in range(max(len(lis), 0 if lis else len(structured))):
        li = lis[i] if i < len(lis) else None
        citation = clean(li.get_text(" ")) if li is not None else clean(structured[i].get("description", ""))
        key = _norm(citation)[:60]
        s: dict = {}
        if li is None:
            s = structured[i]
        else:
            # Look from the expected position onwards (entries can only be missing, not reordered).
            for j in list(range(cursor, len(structured))) + list(range(0, cursor)):
                if key and keys[j] and (keys[j] == key or key.startswith(keys[j][:40])):
                    s = structured[j]
                    cursor = j + 1
                    break
        title = clean(s.get("title", ""))
        if title and _norm(title)[:30] not in _norm(citation):
            s, title = {}, ""  # stale details of another reference
        url = s.get("pmid") or None
        if url and not str(url).startswith("http"):
            url = None  # "javascript:alert('بدون لینک')" = no link
        pmid = re.search(r"(\d+)\s*/?$", url).group(1) if url and re.search(r"pubmed[^/]*/(\d+)", url) else None
        items.append({k: v for k, v in {
            "n": i + 1,
            "citation": citation,
            "title": title or None,
            "authors": clean(s.get("authors", "")) or None,
            "source": clean(s.get("source", "")) or None,
            "pmid": pmid,
            "url": url,
            "affiliation": clean(s.get("affiliation", "")) or None,
        }.items() if v is not None})
    return items


def parse_outline_lists(root: Tag) -> tuple[list[dict], list[dict]]:
    graphics, related = [], []
    nav = root.find(id="outlineGraphics")
    if nav:
        for group in nav.select(".relatedGraphicsHeading"):
            gtype = clean(group.get_text(" "))
            ul = group.find_next_sibling("ul")
            for a in ul.find_all("a") if ul else []:
                graphics.append({"id": show_id(a.get("href")), "title": clean(a.get_text(" ")).lstrip("- ").strip(), "group": gtype})
    nav = root.find(id="outlineTopics")
    if nav:
        for a in nav.find_all("a"):
            info = link_info(a)
            related.append({"id": info.get("target_id"), "title": clean(a.get_text(" ")), "topic_type": info.get("topic_type") or info["type"]})
    return graphics, related


def parse_topic_like(root: Tag, page: dict) -> dict:
    out: dict = {}
    out["contributors"] = parse_contributors(root)
    out.update(parse_dates(root))
    topic_text = root.find(id="topicText")
    blocks = topic_blocks(topic_text) if topic_text else []
    out["sections"] = build_sections(blocks)
    resolve_section_links(out["sections"])
    out["references"] = parse_references(root, page.get("references"))
    out["graphics"], out["related_topics"] = parse_outline_lists(root)
    inline_graphics = {}
    for s in out["sections"]:
        for b in s["blocks"]:
            for l in b.get("links", []):
                if l["type"] == "graphic" and l.get("target_id") is not None:
                    inline_graphics.setdefault(str(l["target_id"]), l["text"])
    labels = {str(g["id"]): g for g in out["graphics"]}
    for gid, label in inline_graphics.items():
        if gid in labels:
            labels[gid]["label"] = label
        else:
            out["graphics"].append({"id": gid, "label": label})
    whats_new = [clean(x.get_text(" ")) for x in root.find_all(id="topicWhatsNewContainer") if clean(x.get_text(" "))]
    if whats_new:
        out["whats_new"] = whats_new
    disclaimer = root.find(id="disclaimer")
    if disclaimer and clean(disclaimer.get_text(" ")):
        out["disclaimer"] = clean(disclaimer.get_text(" "))
    return out


def parse_drug(root: Tag, page: dict) -> dict:
    out: dict = {"contributors": parse_contributors(root)}
    out.update(parse_dates(root))
    blocks: list[dict] = []
    topic_text = root.find(id="topicText")
    for div in topic_text.find_all("div", class_="drugH1Div", recursive=False) if topic_text else []:
        if "visuallyHidden" in (div.get("class") or []):
            continue
        h2 = div.find("h2", class_="drugH1")
        title = clean(h2.get_text(" ")) if h2 else None
        if h2:
            h2.extract()
        if title:
            blocks.append({"type": "heading", "level": 2, "text": title, "markdown": escape_md(title), "anchor": div.get("id")})
        blocks.extend(generic_blocks(div))
    leftovers = [c for c in (topic_text.children if topic_text else []) if isinstance(c, Tag) and "drugH1Div" not in (c.get("class") or [])]
    for c in leftovers:
        blocks.extend(generic_blocks(BeautifulSoup(f"<x>{c}</x>", "lxml").x))
    lexi = root.find(class_="lexiSectionElem")
    if lexi and clean(lexi.get_text(" ")):
        out["lexicomp_header"] = clean(lexi.get_text(" "))
    out["sections"] = build_sections(blocks)
    out["references"] = parse_references(root, page.get("references"))
    out["graphics"], out["related_topics"] = parse_outline_lists(root)
    brand = {}
    for s in out["sections"]:
        if s["title"] and s["title"].lower().startswith("brand names"):
            brand[s["title"].split(":", 1)[-1].strip() or s["title"]] = [b["text"].rstrip(";") for b in s["blocks"] if b["type"] == "list_item"]
    if brand:
        out["brand_names"] = brand
    return out


def parse_calculator(root: Tag, page: dict) -> dict:
    out: dict = {}
    body = root.find(id="topicText") or root
    inputs = []
    for inp in body.find_all(["input", "select"]):
        row = inp.find_parent("tr")
        label = clean(row.get_text(" ")) if row else clean(inp.get("name") or "")
        inputs.append({"name": inp.get("name") or inp.get("id"), "type": inp.get("type") or inp.name, "label": label,
                       "options": [clean(o.get_text(" ")) for o in inp.find_all("option")] or None})
    out["inputs"] = [{k: v for k, v in i.items() if v} for i in inputs]
    for key, sel in (("notes", "#calc_notes"), ("equations", "#calc_equation"), ("tables", "#calc_tables"), ("references_text", "#pretextrefs")):
        el = body.select_one(sel)
        if el and clean(el.get_text(" ")):
            out[key] = generic_blocks(el)
    blocks = generic_blocks(body)
    out["sections"] = build_sections(blocks, page.get("title"))
    disclaimer = root.find(id="disclaimerCalculator")
    if disclaimer and clean(disclaimer.get_text(" ")):
        out["disclaimer"] = clean(disclaimer.get_text(" "))
    out["references"] = parse_references(root, page.get("references"))
    return out


def parse_graphic(root: Tag, page: dict, assets_dir: Path, rel_assets: str) -> dict:
    out: dict = {"figures": []}
    for n, fig in enumerate(root.select(".graphic .figure"), 1):
        f: dict = {}
        ttl = fig.find(class_="ttl")
        f["title"] = clean(ttl.get_text(" ")) if ttl else None
        content = fig.find(class_="cntnt")
        blocks = generic_blocks(content) if content else []
        f["blocks"] = blocks
        images = []
        for m, img in enumerate(content.find_all("img") if content else [], 1):
            src = img.get("src") or ""
            mt = re.match(r"data:(?:image/)?([a-z0-9.+-]+);base64,(.*)$", src, re.S | re.I)
            if mt:
                ext = {"jpeg": "jpg", "svg+xml": "svg"}.get(mt.group(1).lower(), mt.group(1).lower())
                data = base64.b64decode(mt.group(2))
                name = f"{page['id'].replace(',', '_')}_{n}_{m}.{ext}"
                assets_dir.mkdir(parents=True, exist_ok=True)
                (assets_dir / name).write_bytes(data)
                image = {"file": f"{rel_assets}/{name}", "format": ext, "bytes": len(data),
                         "sha256": hashlib.sha256(data).hexdigest(), "alt": img.get("alt") or None}
                if img.get("data-original-src"):
                    image["original_url"] = img["data-original-src"]
                images.append(image)
            elif src:
                images.append({"url": src, "alt": img.get("alt") or None})
        if images:
            f["images"] = images
        # Text description of an image (alt text), kept even when the picture itself is missing.
        described = [clean(i.get("alt") or "") for i in (content.find_all("img") if content else [])]
        described = [d for d in described if len(d) > 40]
        if described:
            f["image_description"] = " ".join(dict.fromkeys(described))
        for key, cls in (("legend", "graphic_lgnd"), ("footnotes", "graphic_footnotes"), ("source", "graphic_reference"),
                         ("copyright", "contractual")):
            el = fig.find(class_=cls)
            if el and clean(el.get_text(" ")):
                f[key] = generic_blocks(el)
        ver = fig.find(id="graphicVersion")
        if ver:
            f["version"] = clean(ver.get_text(" "))
        out["figures"].append(f)
    kinds = [b["type"] for f in out["figures"] for b in f["blocks"]]
    out["content_type"] = "table" if "table" in kinds else "image" if any(f.get("images") for f in out["figures"]) else "text"
    return out


# --------------------------------------------------------------------------- markdown rendering

def block_md(b: dict) -> str:
    if b["type"] == "list_item":
        return "  " * (b.get("indent", 1) - 1) + ("1. " if b.get("ordered") else "- ") + b["markdown"]
    if b["type"] == "heading":
        return "#" * min(6, b["level"] + 1) + " " + b["markdown"]
    return b["markdown"]


def render_markdown(doc: dict) -> str:
    lines = [f"# {doc['title']}", ""]
    meta = []
    for key in ("version", "literature_review_current_through", "topic_last_updated"):
        if doc.get(key):
            meta.append(f"{key.replace('_', ' ').capitalize()}: {doc[key]}")
    for role, names in (doc.get("contributors") or {}).items():
        meta.append(f"{role.replace('_', ' ').capitalize()}: {'; '.join(names)}")
    if meta:
        lines += ["  \n".join(meta), ""]
    for s in doc.get("sections", []):
        if s.get("title") and s["title"] != doc["title"]:
            lines += ["#" * min(6, s["level"] + 1) + " " + s["title"], ""]
        prev = None
        for b in s["blocks"]:
            if prev == "list_item" and b["type"] != "list_item":
                lines.append("")
            lines.append(block_md(b))
            if b["type"] != "list_item":
                lines.append("")
            prev = b["type"]
        lines.append("")
    for f in doc.get("figures", []):
        if f.get("title"):
            lines += [f"## {f['title']}", ""]
        lines += [block_md(b) for b in f["blocks"]] + [""]
        for img in f.get("images", []):
            lines += [f"![{f.get('title') or 'image'}]({img.get('file') or img.get('url')})", ""]
        if f.get("image_description"):
            lines += [f"**Image description:** {f['image_description']}", ""]
        for key in ("legend", "footnotes", "source", "copyright"):
            if f.get(key):
                lines += [f"**{key.capitalize()}:** " + " ".join(b["markdown"] for b in f[key]), ""]
    if doc.get("references"):
        lines += ["## References", ""]
        lines += [f"{r['n']}. {escape_md(r['citation'])}" + (f" PMID: {r['pmid']}" if r.get("pmid") else "") for r in doc["references"]]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip() + "\n"


def plain_text(doc: dict) -> str:
    parts = []
    for s in doc.get("sections", []):
        if s.get("title"):
            parts.append(s["title"])
        parts += [b["text"] for b in s["blocks"]]
    for f in doc.get("figures", []):
        parts += [f.get("title") or ""] + [b["text"] for b in f["blocks"]]
        parts.append(f.get("image_description") or "")
        for key in ("legend", "footnotes", "source", "copyright"):
            parts += [b["text"] for b in f.get(key, [])]
    return "\n\n".join(p for p in parts if p)


# --------------------------------------------------------------------------- categories from the map

class MapIndex:
    def __init__(self, graph_path: Path):
        graph = json.loads(graph_path.read_text())
        self.title = {n["key"]: n["title"] for n in graph["nodes"]}
        self.parents: dict[str, list[str]] = defaultdict(list)
        for e in graph["edges"]:
            self.parents[e["to"]].append(e["from"])
        self.depth = self._depths(graph)

    def _depths(self, graph) -> dict[str, int]:
        children = defaultdict(list)
        for e in graph["edges"]:
            if e["to"].startswith("directory:"):
                children[e["from"]].append(e["to"])
        depth = {"directory:root": 0}
        q = deque(["directory:root"])
        while q:
            k = q.popleft()
            for c in children[k]:
                if c not in depth:
                    depth[c] = depth[k] + 1
                    q.append(c)
        return depth

    def paths(self, page_id: str, limit: int = 8) -> list[list[str]]:
        """Shortest map path (titles) to each directory that lists this page directly."""
        out = []
        for parent in self.parents.get(f"article:{page_id}", []):
            path = [parent]
            seen = {parent}
            while path[-1] != "directory:root":
                ups = [p for p in self.parents.get(path[-1], []) if p not in seen and p in self.depth]
                if not ups:
                    break
                nxt = min(ups, key=lambda p: self.depth[p])
                if self.depth[nxt] >= self.depth.get(path[-1], 99):
                    break
                path.append(nxt)
                seen.add(nxt)
            titles = [self.title.get(k, k) for k in reversed(path) if k != "directory:root"]
            if titles and titles not in out:
                out.append(titles)
        out.sort(key=len)
        return out[:limit]


# --------------------------------------------------------------------------- driver

def parse_payload(page: dict, assets_dir: Path, rel_assets: str, index: MapIndex | None) -> dict:
    soup = BeautifulSoup(page["html"], "lxml")
    root = soup.select_one(".uptodate2") or soup
    kind = page["kind"]
    doc = {
        "schema_version": 2,
        "parser_version": PARSER_VERSION,
        "id": page["id"],
        "kind": kind,
        "title": page["title"],
        "url": page["url"],
        "version": page.get("version"),
        "fetched_at": page.get("fetched_at"),
        "crawler": page.get("crawler"),
        "parent": page.get("parent"),
        "source_sha256": hashlib.sha256(page["html"].encode()).hexdigest(),
    }
    # Drug pages put the update date into the version line:
    # "This topic last updated: Sep 29, 2026 | Topic 9010 Version 346.0"
    m = re.match(r"\s*This topic last updated:\s*(.+?)\s*\|\s*(.+)$", doc["version"] or "")
    if m:
        doc["topic_last_updated"], doc["version"] = m.group(1), m.group(2)
    if index is not None:
        doc["categories"] = index.paths(str(page["id"]))
    if kind == "graphic":
        doc.update(parse_graphic(root, page, assets_dir, rel_assets))
    elif kind == "drug":
        doc.update(parse_drug(root, page))
    elif kind == "calculator":
        doc.update(parse_calculator(root, page))
    else:
        doc.update(parse_topic_like(root, page))
    outline = root.select("#innerOutline a[href^='#']")
    if outline:
        doc["outline"] = [{"anchor": a["href"][1:], "title": clean(a.get_text(" "))} for a in outline]
    doc["markdown"] = render_markdown(doc)
    doc["plain_text"] = plain_text(doc)
    doc["stats"] = {
        "words": len(doc["plain_text"].split()),
        "sections": len(doc.get("sections", [])),
        "references": len(doc.get("references", [])),
        "links": sum(len(b.get("links", [])) for s in doc.get("sections", []) for b in s["blocks"]),
        "citations": sum(len(b.get("citations", [])) for s in doc.get("sections", []) for b in s["blocks"]),
    }
    return doc


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("ids", nargs="*", help="only these page ids (default: all raw pages)")
    ap.add_argument("--data-dir", default="data")
    ap.add_argument("--graph", default="uptodate_directory_graph.json")
    ap.add_argument("--force", action="store_true", help="re-parse even when the output is current")
    args = ap.parse_args(argv)

    data = Path(args.data_dir)
    raw_dir, out_dir, assets_dir = data / "raw", data / "parsed", data / "assets"
    out_dir.mkdir(parents=True, exist_ok=True)
    index = MapIndex(Path(args.graph)) if Path(args.graph).exists() else None
    files = [raw_dir / f"{i}.json.gz" for i in args.ids] if args.ids else sorted(raw_dir.glob("*.json.gz"))
    ok = failed = skipped = 0
    for f in files:
        target = out_dir / (f.name[: -len(".json.gz")] + ".json")
        if not args.force and target.exists() and target.stat().st_mtime >= f.stat().st_mtime:
            prev = json.loads(target.read_text())
            if prev.get("parser_version") == PARSER_VERSION:
                skipped += 1
                continue
        try:
            page = json.loads(gzip.decompress(f.read_bytes()))
            doc = parse_payload(page, assets_dir, "../assets", index)
            tmp = target.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
            tmp.replace(target)
            ok += 1
        except Exception as exc:  # keep going; report at the end
            failed += 1
            print(f"FAILED {f.name}: {type(exc).__name__}: {exc}", file=sys.stderr)
    print(f"parsed {ok}, skipped {skipped} (current), failed {failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
