#!/usr/bin/env python3
"""Read a .docx without installing anything: headings, paragraphs, tables, comments.

Uses only the Python standard library. The archive is never extracted to disk.
"""
from __future__ import annotations

import argparse
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W}
W_P = f"{{{W}}}p"
W_TBL = f"{{{W}}}tbl"
W_TR = f"{{{W}}}tr"
W_TC = f"{{{W}}}tc"
W_T = f"{{{W}}}t"
W_TAB = f"{{{W}}}tab"
W_BR = f"{{{W}}}br"
W_STYLE = f"{{{W}}}pStyle"
W_VAL = f"{{{W}}}val"
W_DEL_TEXT = f"{{{W}}}delText"
W_INS = f"{{{W}}}ins"
W_DEL = f"{{{W}}}del"


def text_of(element: ET.Element) -> str:
    """Concatenate visible text, skipping deleted text and noting line breaks."""
    parts: list[str] = []

    def walk(node: ET.Element, deleted: bool = False) -> None:
        for child in node:
            tag = child.tag
            if tag == W_DEL or tag == W_DEL_TEXT:
                continue
            if tag == W_T:
                parts.append(child.text or "")
            elif tag == W_TAB:
                parts.append("\t")
            elif tag == W_BR:
                parts.append("\n")
            else:
                walk(child, deleted)

    walk(element)
    return "".join(parts)


def paragraph_style(p: ET.Element) -> str:
    ppr = p.find(f"{{{W}}}pPr")
    if ppr is None:
        return ""
    style = ppr.find(W_STYLE)
    if style is None:
        return ""
    return (style.get(W_VAL) or "").lower()


def read_paragraph(p: ET.Element) -> tuple[str, str, bool]:
    text = text_of(p).rstrip()
    style = paragraph_style(p)
    has_del = p.find(f".//{{{W}}}del") is not None or p.find(f".//{W_DEL_TEXT}") is not None
    has_ins = p.find(f".//{W_INS}") is not None
    if style.startswith("heading"):
        match = re.search(r"(\d)", style)
        level = int(match.group(1)) if match else 1
        prefix = "#" * max(1, min(6, level))
        text = f"{prefix} {text}" if text else ""
    elif style == "title" and text:
        text = f"# {text}"
    if has_del:
        text = f"{text} <!-- contains deleted text -->" if text else "<!-- deleted paragraph -->"
    elif has_ins and text:
        text = f"{text} <!-- contains tracked insertion -->"
    return text, style, has_del


def read_table(tbl: ET.Element) -> list[list[str]]:
    rows: list[list[str]] = []
    for tr in tbl.findall(W_TR):
        cells = []
        for tc in tr.findall(W_TC):
            paragraphs = [text_of(p).strip() for p in tc.findall(W_P)]
            cells.append("<br>".join(x for x in paragraphs if x))
        rows.append(cells)
    return rows


def markdown_table(rows: list[list[str]]) -> list[str]:
    if not rows:
        return []
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    escape = lambda s: s.replace("|", "\\|").replace("\n", "<br>")
    out = ["| " + " | ".join(escape(c) for c in rows[0]) + " |"]
    out.append("| " + " | ".join("---" for _ in range(width)) + " |")
    for row in rows[1:]:
        out.append("| " + " | ".join(escape(c) for c in row) + " |")
    return out


def parse_document(xml_bytes: bytes) -> tuple[list[dict], list[dict]]:
    root = ET.fromstring(xml_bytes)
    body = root.find(f"{{{W}}}body")
    blocks: list[dict] = []
    tables: list[dict] = []
    if body is None:
        return blocks, tables
    for child in body:
        if child.tag == W_P:
            text, style, tracked = read_paragraph(child)
            blocks.append({"type": "paragraph", "style": style, "text": text, "tracked": tracked})
        elif child.tag == W_TBL:
            rows = read_table(child)
            tables.append({"rows": rows})
            blocks.append({"type": "table", "rows": rows})
    return blocks, tables


def parse_comments(zf: zipfile.ZipFile) -> list[dict]:
    try:
        data = zf.read("word/comments.xml")
    except KeyError:
        return []
    root = ET.fromstring(data)
    out = []
    for comment in root:
        text = " ".join(t for t in (text_of(p).strip() for p in comment.findall(W_P)) if t)
        out.append(
            {
                "id": comment.get(f"{{{W}}}id", ""),
                "author": comment.get(f"{{{W}}}author", ""),
                "date": comment.get(f"{{{W}}}date", ""),
                "text": text,
            }
        )
    return out


def read_part(zf: zipfile.ZipFile, name: str) -> str | None:
    try:
        return zf.read(name).decode("utf-8", errors="replace")
    except KeyError:
        return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read a .docx with the standard library")
    parser.add_argument("docx")
    parser.add_argument("--json", action="store_true", help="emit structured JSON")
    parser.add_argument("--all", action="store_true", help="include headers and footers")
    args = parser.parse_args(argv)

    try:
        with zipfile.ZipFile(args.docx) as zf:
            names = set(zf.namelist())
            if "word/document.xml" not in names:
                print(f"error: {args.docx} has no word/document.xml", file=sys.stderr)
                return 1
            blocks, tables = parse_document(zf.read("word/document.xml"))
            comments = parse_comments(zf)
            headers: dict[str, list[dict]] = {}
            footers: dict[str, list[dict]] = {}
            if args.all:
                for name in sorted(names):
                    if re.fullmatch(r"word/(header|footer)\d*\.xml", name):
                        b, _ = parse_document(zf.read(name))
                        target = headers if "/header" in name else footers
                        target[name] = b
            props = read_part(zf, "docProps/core.xml")
    except (OSError, zipfile.BadZipFile, ET.ParseError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    if args.json:
        payload = {"blocks": blocks, "comments": comments}
        if args.all:
            payload["headers"] = headers
            payload["footers"] = footers
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    lines: list[str] = []
    if props:
        title = re.search(r"<dc:title>(.*?)</dc:title>", props, re.S)
        creator = re.search(r"<dc:creator>(.*?)</dc:creator>", props, re.S)
        if title and title.group(1).strip():
            lines.append(f"Title: {title.group(1).strip()}")
        if creator and creator.group(1).strip():
            lines.append(f"Author: {creator.group(1).strip()}")
        if lines:
            lines.append("")
    for block in blocks:
        if block["type"] == "paragraph":
            if block["text"]:
                lines.append(block["text"])
                lines.append("")
        else:
            lines.extend(markdown_table(block["rows"]))
            lines.append("")
    if comments:
        lines.append("## Comments")
        lines.append("")
        for c in comments:
            meta = " ".join(x for x in (c["author"], c["date"]) if x)
            lines.append(f"- [{meta}] {c['text']}" if meta else f"- {c['text']}")
        lines.append("")
    for label, group in (("Headers", headers), ("Footers", footers)):
        for name, entries in group.items():
            text = " / ".join(b["text"] for b in entries if b.get("text"))
            if text:
                lines.append(f"{label} ({posixpath.basename(name)}): {text}")
                lines.append("")
    print("\n".join(lines).rstrip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
