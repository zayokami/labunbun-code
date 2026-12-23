#!/usr/bin/env python3
"""Structural validation for a .docx archive using the standard library."""
from __future__ import annotations

import argparse
import posixpath
import sys
import zipfile
import xml.etree.ElementTree as ET

REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
REQUIRED_PARTS = ("[Content_Types].xml", "_rels/.rels", "word/document.xml")


def check_relationships(zf: zipfile.ZipFile, names: set[str]) -> list[str]:
    problems: list[str] = []
    for name in sorted(names):
        if not name.endswith(".rels"):
            continue
        try:
            root = ET.fromstring(zf.read(name))
        except ET.ParseError as error:
            problems.append(f"{name}: not well-formed: {error}")
            continue
        base = posixpath.dirname(posixpath.dirname(name))
        for rel in root.findall(f"{{{REL_NS}}}Relationship"):
            if rel.get("TargetMode") == "External":
                continue
            target = rel.get("Target", "")
            if not target:
                continue
            resolved = posixpath.normpath(posixpath.join(base, target.lstrip("/")))
            if resolved not in names:
                problems.append(f"{name}: relationship target missing: {target}")
    return problems


def validate(path: str) -> list[str]:
    problems: list[str] = []
    try:
        with zipfile.ZipFile(path) as zf:
            bad = zf.testzip()
            if bad is not None:
                problems.append(f"corrupt archive entry: {bad}")
            names = set(zf.namelist())
            for required in REQUIRED_PARTS:
                if required not in names:
                    problems.append(f"missing required part: {required}")
            if any(name.endswith("/") for name in names):
                problems.append("archive contains folder entries; Word may reject it in some editors")
            for name in sorted(names):
                if name.endswith((".xml", ".rels")):
                    try:
                        ET.fromstring(zf.read(name))
                    except ET.ParseError as error:
                        problems.append(f"{name}: XML parse error: {error}")
            problems.extend(check_relationships(zf, names))
    except (OSError, zipfile.BadZipFile) as error:
        problems.append(f"cannot open archive: {error}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate a .docx structurally")
    parser.add_argument("docx")
    parser.add_argument("--strict-folders", action="store_true", help="treat folder entries as an error")
    args = parser.parse_args(argv)
    problems = validate(args.docx)
    if args.strict_folders:
        filtered = problems
    else:
        filtered = [p for p in problems if not p.startswith("archive contains folder entries")]
    if filtered:
        for problem in filtered:
            print(f"error: {problem}", file=sys.stderr)
        return 1
    print(f"ok: {args.docx}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
