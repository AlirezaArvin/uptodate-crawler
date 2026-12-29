#!/usr/bin/env python3
"""RAG export: data/parsed/*.json -> data/rag/documents.jsonl + data/rag/chunks.jsonl

documents.jsonl  one line per page: all metadata, references, outline, graphics
                 lists, related topics (everything except the body text).
chunks.jsonl     section-aware text chunks ready for embedding:
                 * never cross a section boundary; tables are split by rows with
                   the header repeated; one chunk per graphic (tables, legends)
                 * "text" starts with a breadcrumb "Title > Section > Subsection"
                 * stable ids: <page id>#<section anchor or sN>#<n>
                 * metadata for filtering and for showing sources: kind, url,
                   version, dates, categories (specialty), cited references
                   (number, citation, PMID), linked graphics, topics and drugs

Image-only graphics (algorithms, pictures) get needs_image_text=true and their
image files, so text can be added later with OCR or a vision model.

    .venv/bin/python export_rag.py [--data-dir data] [--target-tokens 450] [--max-tokens 800]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path


LINK_RE = re.compile(r"\[([^\]]+)\]\((?:https?://|\.\./)[^)\s]+\)")


def strip_links(md: str) -> str:
    """'[epinephrine](https://...)' -> 'epinephrine': link targets live in the chunk metadata."""
    return LINK_RE.sub(r"\1", md)


def tokens(text: str) -> int:
    """Rough token estimate (English medical text: ~4 characters per token)."""
    return max(1, (len(text) + 3) // 4)


def block_md(b: dict) -> str:
    md = strip_links(b["markdown"])
    if b["type"] == "list_item":
        return "  " * (b.get("indent", 1) - 1) + ("1. " if b.get("ordered") else "- ") + md
    if b["type"] == "heading":
        return "**" + md.strip("*") + "**"
    return md


def split_table(md: str, max_tokens: int) -> list[str]:
    lines = md.split("\n")
    if len(lines) > 2 and lines[1].startswith("|---"):
        head, body = lines[:2], lines[2:]
    else:
        head, body = [], lines
    parts, cur = [], []
    for line in body:
        if cur and tokens("\n".join(head + cur + [line])) > max_tokens:
            parts.append("\n".join(head + cur))
            cur = []
        cur.append(line)
    if cur:
        parts.append("\n".join(head + cur))
    return parts


def split_long(text: str, max_tokens: int) -> list[str]:
    """Split an over-long paragraph at sentence boundaries."""
    sentences = re.split(r"(?<=[.;!?])\s+(?=[A-Z(\[])", text)
    parts, cur = [], ""
    for s in sentences:
        if cur and tokens(cur + " " + s) > max_tokens:
            parts.append(cur)
            cur = s
        else:
            cur = f"{cur} {s}".strip()
    if cur:
        parts.append(cur)
    return parts


def pieces(blocks: list[dict], max_tokens: int):
    """Yield (markdown, block) units no larger than max_tokens."""
    for b in blocks:
        md = block_md(b)
        if not md.strip():
            continue
        if tokens(md) <= max_tokens:
            yield md, b
        elif b["type"] == "table":
            for part in split_table(md, max_tokens):
                yield part, b
        else:
            for part in split_long(md, max_tokens):
                yield part, b


def group(units, target: int, max_tokens: int):
    cur, cur_blocks = [], []
    for md, b in units:
        size = tokens("\n\n".join(cur + [md]))
        if cur and (size > max_tokens or tokens("\n\n".join(cur)) >= target):
            yield "\n\n".join(cur), cur_blocks
            cur, cur_blocks = [], []
        cur.append(md)
        cur_blocks.append(b)
    if cur:
        yield "\n\n".join(cur), cur_blocks


def page_meta(doc: dict) -> dict:
    cats = doc.get("categories") or []
    meta = {
        "kind": doc["kind"],
        "url": doc.get("url"),
        "version": doc.get("version"),
        "topic_last_updated": doc.get("topic_last_updated"),
        "literature_review_current_through": doc.get("literature_review_current_through"),
        "fetched_at": doc.get("fetched_at"),
        "categories": [" > ".join(c) for c in cats],
        "specialties": sorted({c[0] for c in cats if c}),
    }
    return {k: v for k, v in meta.items() if v not in (None, [], "")}


def chunk_page(doc: dict, graphic_titles: dict, target: int, max_tokens: int) -> list[dict]:
    refs = {r["n"]: r for r in doc.get("references", [])}
    meta = page_meta(doc)
    chunks = []
    for si, section in enumerate(doc.get("sections", [])):
        path = [p for p in (section.get("path") or []) if p and p != doc["title"]]
        anchor = section.get("id") or f"s{si}"
        crumb = " > ".join([doc["title"]] + path)
        for n, (body, blocks) in enumerate(group(pieces(section["blocks"], max_tokens), target, max_tokens)):
            cites = sorted({c for b in blocks for c in b.get("citations", [])})
            links = [l for b in blocks for l in b.get("links", [])]
            graphics, linked, seen = [], [], set()
            for l in links:
                key = (l["type"], str(l.get("target_id")))
                if l.get("target_id") is None or key in seen:
                    continue
                seen.add(key)
                if l["type"] == "graphic":
                    gid = str(l["target_id"])
                    graphics.append({"id": gid, "label": l["text"], "title": graphic_titles.get(gid)})
                elif l["type"] in ("topic", "drug"):
                    linked.append({"type": l["type"], "id": l["target_id"], "text": l["text"]})
            chunk = {
                "chunk_id": f"{doc['id']}#{anchor}#{n}",
                "doc_id": doc["id"],
                "title": doc["title"],
                "section": path[-1] if path else None,
                "section_path": path,
                "section_anchor": section.get("id"),
                "text": f"{crumb}\n\n{body}",
                "tokens_est": tokens(body),
                **meta,
            }
            if cites:
                chunk["citations"] = [
                    {k: v for k, v in {"n": c, "citation": refs.get(c, {}).get("citation"), "pmid": refs.get(c, {}).get("pmid")}.items() if v is not None}
                    for c in cites
                ]
            if graphics:
                chunk["graphics"] = graphics
            if linked:
                chunk["links"] = linked
            if doc["kind"] == "drug" and doc.get("brand_names"):
                chunk["brand_names"] = sorted({n for names in doc["brand_names"].values() for n in names})[:50]
            chunks.append(chunk)
    return chunks


def chunk_graphic(doc: dict, used_in: list[dict], target: int, max_tokens: int, specialties: list[str]) -> list[dict]:
    meta = page_meta(doc)
    if specialties:
        meta["specialties"] = specialties  # inherited from the pages that show this graphic
    chunks = []
    for fi, fig in enumerate(doc.get("figures", [])):
        title = fig.get("title") or doc["title"]
        extra = []
        if fig.get("image_description"):
            extra.append(f"**Image description:** {fig['image_description']}")
        for key, label in (("legend", "Legend"), ("footnotes", "Notes"), ("source", "Source"), ("copyright", "Copyright")):
            if fig.get(key):
                extra.append(f"**{label}:** " + " ".join(strip_links(b["markdown"]) for b in fig[key]))
        images = fig.get("images", [])
        has_text = sum(len(b.get("text", "")) for b in fig.get("blocks", [])) > 40 or bool(fig.get("image_description"))
        context = f"{title}\n(UpToDate graphic {doc['id']}" + (
            f"; shown in: {'; '.join(u['title'] for u in used_in[:5])})" if used_in else ")"
        )
        units = list(pieces(fig.get("blocks", []), max_tokens)) + [(e, {}) for e in extra]
        if not units:
            units = [("[Image only: no text in the source; see images]", {})]
        for n, (body, _) in enumerate(group(units, target, max_tokens)):
            chunk = {
                "chunk_id": f"{doc['id']}#fig{fi}#{n}",
                "doc_id": doc["id"],
                "title": title,
                "section": None,
                "section_path": [],
                "text": f"{context}\n\n{body}",
                "tokens_est": tokens(body),
                **meta,
                "graphic_content_type": doc.get("content_type"),
                "used_in": used_in,
            }
            if images:
                chunk["images"] = [i.get("file") or i.get("url") for i in images]
                chunk["needs_image_text"] = not has_text
            chunks.append(chunk)
    return chunks


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data-dir", default="data")
    ap.add_argument("--target-tokens", type=int, default=450)
    ap.add_argument("--max-tokens", type=int, default=800)
    args = ap.parse_args(argv)
    data = Path(args.data_dir)
    parsed = sorted((data / "parsed").glob("*.json"))
    if not parsed:
        print(f"No parsed pages in {data / 'parsed'}: run `npm run parse` first.", file=sys.stderr)
        return 1
    out = data / "rag"
    out.mkdir(parents=True, exist_ok=True)

    # First pass: graphic titles and which pages use each graphic.
    graphic_titles: dict[str, str] = {}
    used_in: dict[str, list[dict]] = defaultdict(list)
    doc_specialties: dict[str, list[str]] = {}
    for f in parsed:
        doc = json.loads(f.read_text(encoding="utf-8"))
        if doc["kind"] == "graphic":
            figs = doc.get("figures") or []
            graphic_titles[str(doc["id"])] = (figs[0].get("title") if figs else None) or doc["title"]
        else:
            doc_specialties[str(doc["id"])] = page_meta(doc).get("specialties", [])
            for g in doc.get("graphics", []):
                if g.get("id") is not None:
                    used_in[str(g["id"])].append({"id": doc["id"], "title": doc["title"]})

    n_docs = n_chunks = n_image_only = 0
    kinds = defaultdict(int)
    with (out / "documents.jsonl.tmp").open("w", encoding="utf-8") as fd, (out / "chunks.jsonl.tmp").open("w", encoding="utf-8") as fc:
        for f in parsed:
            doc = json.loads(f.read_text(encoding="utf-8"))
            record = {k: v for k, v in doc.items() if k not in ("sections", "markdown", "plain_text")}
            if doc["kind"] == "graphic":
                record["used_in"] = used_in.get(str(doc["id"]), [])
                inherited = sorted({s for u in record["used_in"] for s in doc_specialties.get(str(u["id"]), [])})
                chunks = chunk_graphic(doc, record["used_in"], args.target_tokens, args.max_tokens, inherited)
            else:
                chunks = chunk_page(doc, graphic_titles, args.target_tokens, args.max_tokens)
            record["chunk_count"] = len(chunks)
            fd.write(json.dumps(record, ensure_ascii=False) + "\n")
            for c in chunks:
                fc.write(json.dumps(c, ensure_ascii=False) + "\n")
                n_image_only += bool(c.get("needs_image_text"))
            n_docs += 1
            n_chunks += len(chunks)
            kinds[doc["kind"]] += 1
    (out / "documents.jsonl.tmp").replace(out / "documents.jsonl")
    (out / "chunks.jsonl.tmp").replace(out / "chunks.jsonl")
    print(f"{n_docs} documents ({dict(kinds)}), {n_chunks} chunks → {out}")
    if n_image_only:
        print(f"{n_image_only} graphic chunks are image-only (needs_image_text=true): add OCR/vision text before indexing.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
