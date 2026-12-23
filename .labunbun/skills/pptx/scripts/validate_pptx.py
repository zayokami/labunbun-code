#!/usr/bin/env python3
"""Structural validation for a .pptx archive using the standard library."""
from __future__ import annotations

import argparse
import posixpath
import sys
import zipfile
import xml.etree.ElementTree as ET

REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REQUIRED = ("[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml")


def resolve_target(base: str, target: str) -> str:
    if target.startswith("/"):
        return target.lstrip("/")
    return posixpath.normpath(posixpath.join(base, target))


def validate(path: str) -> list[str]:
    problems: list[str] = []
    try:
        with zipfile.ZipFile(path) as zf:
            bad = zf.testzip()
            if bad is not None:
                problems.append(f"corrupt archive entry: {bad}")
            names = set(zf.namelist())
            for required in REQUIRED:
                if required not in names:
                    problems.append(f"missing required part: {required}")
            if "ppt/presentation.xml" in names:
                try:
                    pres = ET.fromstring(zf.read("ppt/presentation.xml"))
                    slide_ids = pres.findall(f"{{{P}}}sldIdLst/{{{P}}}sldId")
                    pres_rels = {}
                    try:
                        rels_root = ET.fromstring(zf.read("ppt/_rels/presentation.xml.rels"))
                        for rel in rels_root.findall(f"{{{REL_NS}}}Relationship"):
                            pres_rels[rel.get("Id")] = resolve_target("ppt", rel.get("Target", ""))
                    except KeyError:
                        problems.append("missing ppt/_rels/presentation.xml.rels")
                    seen = set()
                    for sld in slide_ids:
                        rid = sld.get(f"{{{R}}}id")
                        target = pres_rels.get(rid)
                        if target is None:
                            problems.append(f"slide relationship missing: {rid}")
                        elif target not in names:
                            problems.append(f"slide part missing: {target}")
                        elif target in seen:
                            problems.append(f"slide referenced twice: {target}")
                        else:
                            seen.add(target)
                    if not slide_ids:
                        problems.append("presentation has no slides")
                except ET.ParseError as error:
                    problems.append(f"ppt/presentation.xml: {error}")
            for name in sorted(names):
                if name.endswith((".xml", ".rels")):
                    try:
                        ET.fromstring(zf.read(name))
                    except ET.ParseError as error:
                        problems.append(f"{name}: XML parse error: {error}")
                if not name.endswith(".rels"):
                    continue
                try:
                    rels_root = ET.fromstring(zf.read(name))
                except ET.ParseError:
                    continue
                if name == "_rels/.rels":
                    base = ""
                else:
                    folder = posixpath.dirname(posixpath.dirname(name))
                    owner = posixpath.basename(name)[: -len(".rels")]
                    base = posixpath.join(folder, owner) if owner else folder
                    base = posixpath.dirname(base)
                for rel in rels_root.findall(f"{{{REL_NS}}}Relationship"):
                    if rel.get("TargetMode") == "External":
                        continue
                    target = rel.get("Target", "")
                    if target and resolve_target(base, target) not in names:
                        problems.append(f"{name}: relationship target missing: {target}")
    except (OSError, zipfile.BadZipFile) as error:
        problems.append(f"cannot open archive: {error}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate a .pptx structurally")
    parser.add_argument("pptx")
    args = parser.parse_args(argv)
    problems = validate(args.pptx)
    if problems:
        for problem in problems:
            print(f"error: {problem}", file=sys.stderr)
        return 1
    print(f"ok: {args.pptx}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
