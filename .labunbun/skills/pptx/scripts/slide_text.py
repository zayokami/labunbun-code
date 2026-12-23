#!/usr/bin/env python3
"""Extract all slide text, tables, chart data, and speaker notes from a .pptx.

Uses only the Python standard library. Also reads .potx templates because the
package layout is the same.
"""
from __future__ import annotations

import argparse
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

P = "http://schemas.openxmlformats.org/presentationml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
REL = "http://schemas.openxmlformats.org/package/2006/relationships"

NS = {"p": P, "a": A, "r": R, "c": C}


def rels_for(zf: zipfile.ZipFile, part: str) -> dict[str, tuple[str, str]]:
    """Map relationship id -> (absolute target part, type) for a package part."""
    folder = posixpath.dirname(part)
    rel_path = posixpath.join(folder, "_rels", posixpath.basename(part) + ".rels")
    try:
        root = ET.fromstring(zf.read(rel_path))
    except (KeyError, ET.ParseError):
        return {}
    out: dict[str, tuple[str, str]] = {}
    for rel in root.findall(f"{{{REL}}}Relationship"):
        rid = rel.get("Id", "")
        target = rel.get("Target", "")
        if not target:
            continue
        if rel.get("TargetMode") == "External":
            continue
        if target.startswith("/"):
            resolved = target.lstrip("/")
        else:
            resolved = posixpath.normpath(posixpath.join(folder, target))
        out[rid] = (resolved, rel.get("Type", ""))
    return out


def paragraph_text(p: ET.Element) -> str:
    return "".join(t.text or "" for t in p.findall(".//a:t", NS))


def is_bullet(p: ET.Element) -> bool:
    ppr = p.find("a:pPr", NS)
    if ppr is None:
        return False
    return ppr.find("a:buChar", NS) is not None or ppr.find("a:buAutoNum", NS) is not None


def extract_shape(shape: ET.Element, rels: dict[str, tuple[str, str]], zf: zipfile.ZipFile):
    result: dict = {"type": "shape", "placeholders": [], "paragraphs": [], "tables": [], "charts": []}
    ph = shape.find("p:nvSpPr/p:nvPr/p:ph", NS)
    if ph is not None:
        result["placeholders"].append(ph.get("type", "body"))
    tx_body = shape.find("p:txBody", NS)
    if tx_body is not None:
        for p in tx_body.findall("a:p", NS):
            text = paragraph_text(p).strip()
            if text:
                result["paragraphs"].append({"text": text, "bullet": is_bullet(p)})
    for tbl in shape.findall(".//a:tbl", NS):
        rows = []
        for tr in tbl.findall("a:tr", NS):
            cells = []
            for tc in tr.findall("a:tc", NS):
                cells.append("\n".join(paragraph_text(p).strip() for p in tc.findall("a:txBody/a:p", NS)).strip())
            rows.append(cells)
        result["tables"].append({"type": "table", "rows": rows})
    for graphic in shape.findall(".//a:graphic", NS):
        data = graphic.find("a:graphicData", NS)
        if data is None:
            continue
        for chart_ref in data.iter():
            if chart_ref.tag == f"{{{C}}}chart":
                rid = chart_ref.get(f"{{{R}}}id")
                if rid and rid in rels:
                    target, _ = rels[rid]
                    try:
                        chart_root = ET.fromstring(zf.read(target))
                    except (KeyError, ET.ParseError):
                        continue
                    series_data = []
                    for ser in chart_root.findall(".//c:ser", NS):
                        name_nodes = ser.findall("c:tx//c:v", NS)
                        name = " ".join(n.text or "" for n in name_nodes)
                        cats = [v.text or "" for v in ser.findall("c:cat//c:pt/c:v", NS)]
                        vals = [v.text or "" for v in ser.findall("c:val//c:pt/c:v", NS)]
                        series_data.append({"name": name, "categories": cats, "values": vals})
                    result["charts"].append({"part": target, "series": series_data})
        if not result["charts"] and data.get("uri", "").endswith("/chart"):
            pass
    return result


def extract_graphic_frame(frame: ET.Element, rels: dict[str, tuple[str, str]], zf: zipfile.ZipFile):
    result = {"type": "shape", "placeholders": [], "paragraphs": [], "tables": [], "charts": []}
    for graphic in frame.findall(".//a:graphic", NS):
        data = graphic.find("a:graphicData", NS)
        if data is None:
            continue
        for chart_ref in data.findall(".//c:chart", NS):
            rid = chart_ref.get(f"{{{R}}}id")
            if not rid or rid not in rels:
                continue
            target, _ = rels[rid]
            try:
                chart_root = ET.fromstring(zf.read(target))
            except (KeyError, ET.ParseError):
                continue
            series_data = []
            for ser in chart_root.findall(".//c:ser", NS):
                name = " ".join(n.text or "" for n in ser.findall("c:tx//c:v", NS))
                cats = [v.text or "" for v in ser.findall("c:cat//c:pt/c:v", NS)]
                vals = [v.text or "" for v in ser.findall("c:val//c:pt/c:v", NS)]
                series_data.append({"name": name, "categories": cats, "values": vals})
            result["charts"].append({"part": target, "series": series_data})
    return result


def slide_paths(zf: zipfile.ZipFile) -> list[str]:
    presentation = "ppt/presentation.xml"
    rels = rels_for(zf, presentation)
    try:
        root = ET.fromstring(zf.read(presentation))
        paths = []
        for sld_id in root.findall("p:sldIdLst/p:sldId", NS):
            rid = sld_id.get(f"{{{R}}}id")
            if rid in rels:
                paths.append(rels[rid][0])
        if paths:
            return paths
    except (KeyError, ET.ParseError):
        pass
    names = [n for n in zf.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)]
    return sorted(names, key=lambda n: int(re.search(r"(\d+)", posixpath.basename(n)).group(1)))


def extract_notes(zf: zipfile.ZipFile, slide: str) -> str:
    rels = rels_for(zf, slide)
    for target, rel_type in rels.values():
        if rel_type.endswith("/notesSlide"):
            try:
                root = ET.fromstring(zf.read(target))
            except (KeyError, ET.ParseError):
                return ""
            lines = []
            for sp in root.findall(".//p:sp", NS):
                ph = sp.find("p:nvSpPr/p:nvPr/p:ph", NS)
                if ph is not None and ph.get("type") == "sldNum":
                    continue
                for p in sp.findall(".//a:p", NS):
                    text = paragraph_text(p).strip()
                    if text:
                        lines.append(text)
            return "\n".join(lines)
    return ""


def extract_slide(zf: zipfile.ZipFile, slide: str) -> dict:
    root = ET.fromstring(zf.read(slide))
    rels = rels_for(zf, slide)
    tree = root.find("p:cSld/p:spTree", NS)
    if tree is None:
        return {"slide": slide, "shapes": [], "notes": ""}
    shapes = []
    for child in tree:
        if child.tag == f"{{{P}}}sp":
            shapes.append(extract_shape(child, rels, zf))
        elif child.tag == f"{{{P}}}graphicFrame":
            shapes.append(extract_graphic_frame(child, rels, zf))
        elif child.tag == f"{{{P}}}grpSp":
            for sp in child.findall(".//p:sp", NS):
                shapes.append(extract_shape(sp, rels, zf))
            for gf in child.findall(".//p:graphicFrame", NS):
                shapes.append(extract_graphic_frame(gf, rels, zf))
    return {"slide": slide, "shapes": shapes, "notes": extract_notes(zf, slide)}


def render_markdown(index: int, slide: dict) -> list[str]:
    lines = [f"<!-- Slide number: {index} -->", ""]
    titles = []
    for shape in slide["shapes"]:
        placeholders = shape.get("placeholders", [])
        is_title = any(p in ("title", "ctrTitle") for p in placeholders)
        for para in shape.get("paragraphs", []):
            if is_title:
                titles.append(para["text"])
            else:
                prefix = "- " if para["bullet"] else ""
                lines.append(f"{prefix}{para['text']}")
                lines.append("")
        for table in shape.get("tables", []):
            rows = table["rows"]
            if not rows:
                continue
            width = max(len(r) for r in rows)
            rows = [r + [""] * (width - len(r)) for r in rows]
            lines.append("| " + " | ".join(c.replace("|", "\\|").replace("\n", "<br>") for c in rows[0]) + " |")
            lines.append("| " + " | ".join("---" for _ in range(width)) + " |")
            for row in rows[1:]:
                lines.append("| " + " | ".join(c.replace("|", "\\|").replace("\n", "<br>") for c in row) + " |")
            lines.append("")
        for chart in shape.get("charts", []):
            lines.append(f"Chart ({posixpath.basename(chart['part'])}):")
            for series in chart["series"]:
                name = series["name"] or "series"
                pairs = [
                    f"{cat}={val}" for cat, val in zip(series["categories"], series["values"])
                ]
                lines.append(f"- {name}: {', '.join(pairs) if pairs else ', '.join(series['values'])}")
            lines.append("")
    if titles:
        header = ["# " + titles[0], ""]
        extras = ["**" + t + "**" for t in titles[1:]]
        lines = lines[:2] + header + extras + ([""] if extras else []) + lines[2:]
    notes = slide.get("notes", "").strip()
    if notes:
        lines.append("Notes:")
        lines.extend(f"> {line}" for line in notes.splitlines())
        lines.append("")
    return lines


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Extract text from a .pptx/.potx")
    parser.add_argument("pptx")
    parser.add_argument("--json", action="store_true", help="emit JSON instead of markdown")
    args = parser.parse_args(argv)
    try:
        with zipfile.ZipFile(args.pptx) as zf:
            paths = slide_paths(zf)
            slides = [extract_slide(zf, path) for path in paths]
    except (OSError, zipfile.BadZipFile, ET.ParseError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(slides, indent=2, ensure_ascii=False))
        return 0
    lines: list[str] = []
    for index, slide in enumerate(slides, start=1):
        lines.extend(render_markdown(index, slide))
    print("\n".join(lines).rstrip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
