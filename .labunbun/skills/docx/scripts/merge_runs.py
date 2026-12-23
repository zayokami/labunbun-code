#!/usr/bin/env python3
"""Merge adjacent identically-formatted text runs in a .docx or unpacked tree.

Word often splits a visible phrase across several <w:r> runs. Merging runs whose
formatting matches makes find-and-replace on word/document.xml reliable without
changing content or appearance. Input may be a .docx (with -o) or an unpacked dir.
"""
from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
W_R = f"{{{W}}}r"
W_RPR = f"{{{W}}}rPr"
W_T = f"{{{W}}}t"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"


def register_namespaces(xml_bytes: bytes) -> None:
    seen: set[str] = set()
    for _, (prefix, uri) in ET.iterparse(__import__("io").BytesIO(xml_bytes), events=("start-ns",)):
        if prefix not in seen:
            ET.register_namespace(prefix, uri)
            seen.add(prefix)


def rpr_key(run: ET.Element) -> bytes:
    rpr = run.find(W_RPR)
    if rpr is None:
        return b""
    return ET.tostring(rpr, encoding="utf-8")


def text_run_only(run: ET.Element) -> ET.Element | None:
    """Return the sole <w:t> if the run contains only rPr and one text node."""
    children = [c for c in run if c.tag != W_RPR]
    if len(children) == 1 and children[0].tag == W_T:
        return children[0]
    return None


def merge_parent(parent: ET.Element) -> int:
    merged = 0
    children = list(parent)
    index = 0
    while index < len(children):
        run = children[index]
        if run.tag != W_R:
            index += 1
            continue
        t = text_run_only(run)
        if t is None:
            index += 1
            continue
        key = rpr_key(run)
        j = index + 1
        while j < len(children):
            nxt = children[j]
            if nxt.tag != W_R or rpr_key(nxt) != key:
                break
            nt = text_run_only(nxt)
            if nt is None:
                break
            t.text = (t.text or "") + (nt.text or "")
            t.set(XML_SPACE, "preserve")
            parent.remove(nxt)
            merged += 1
            j += 1
        children = list(parent)
        index += 1
    return merged


def merge_xml(xml_bytes: bytes) -> tuple[bytes, int]:
    register_namespaces(xml_bytes)
    root = ET.fromstring(xml_bytes)
    total = 0
    for element in root.iter():
        total += merge_parent(element)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True), total


def rewrite_docx(source: str, output: str) -> int:
    temp_dir = tempfile.mkdtemp(prefix="lbb-docx-merge-")
    try:
        with zipfile.ZipFile(source) as zf:
            for name in zf.namelist():
                if name.startswith("/") or ".." in name.split("/"):
                    raise ValueError(f"unsafe archive entry: {name}")
                zf.extract(name, temp_dir)
        target = os.path.join(temp_dir, "word", "document.xml")
        if not os.path.isfile(target):
            raise ValueError("missing word/document.xml")
        with open(target, "rb") as fh:
            xml_bytes = fh.read()
        merged_xml, count = merge_xml(xml_bytes)
        with open(target, "wb") as fh:
            fh.write(merged_xml)
        tmp_out = output + ".tmp"
        with zipfile.ZipFile(tmp_out, "w", zipfile.ZIP_DEFLATED) as out:
            for root, _, files in os.walk(temp_dir):
                files.sort()
                for filename in files:
                    full = os.path.join(root, filename)
                    arcname = os.path.relpath(full, temp_dir).replace(os.sep, "/")
                    out.write(full, arcname)
        os.replace(tmp_out, output)
        return count
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def rewrite_dir(directory: str) -> int:
    target = os.path.join(directory, "word", "document.xml")
    if not os.path.isfile(target):
        raise ValueError(f"{directory} has no word/document.xml")
    with open(target, "rb") as fh:
        xml_bytes = fh.read()
    merged_xml, count = merge_xml(xml_bytes)
    with open(target, "wb") as fh:
        fh.write(merged_xml)
    return count


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Merge adjacent identically formatted runs")
    parser.add_argument("input", help="unpacked directory or .docx file")
    parser.add_argument("-o", "--output", help="output .docx (required for .docx input)")
    args = parser.parse_args(argv)
    try:
        if os.path.isdir(args.input):
            count = rewrite_dir(args.input)
            print(f"merged {count} adjacent runs in {args.input}")
            return 0
        if not args.output:
            print("error: pass -o OUTPUT for a .docx input", file=sys.stderr)
            return 2
        count = rewrite_docx(args.input, args.output)
        print(f"merged {count} adjacent runs into {args.output}")
        return 0
    except Exception as error:  # noqa: BLE001 - CLI reports the reason
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
