#!/usr/bin/env python3
"""Small, dependency-light PDF command line tool built on pypdf.

Run with -h for usage. pypdf is imported lazily so `info` on a missing install
prints an actionable message instead of a traceback.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def require_pypdf():
    try:
        import pypdf  # type: ignore

        return pypdf
    except ImportError:
        print(
            "error: pypdf is not installed; run: python -m pip install pypdf",
            file=sys.stderr,
        )
        raise SystemExit(2)


def parse_pages(spec: str | None, page_count: int) -> list[int]:
    if not spec:
        return list(range(page_count))
    result: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_s, end_s = part.split("-", 1)
            start = int(start_s) if start_s else 1
            end = int(end_s) if end_s else page_count
            if start > end:
                raise ValueError(f"empty page range: {part}")
            result.extend(range(start - 1, end))
        else:
            result.append(int(part) - 1)
    for index in result:
        if index < 0 or index >= page_count:
            raise ValueError(f"page out of range: {index + 1} (document has {page_count})")
    return result


def field_id_of(annotation) -> str | None:
    parts: list[str] = []
    node = annotation
    seen = set()
    while node is not None:
        key = id(node)
        if key in seen:
            break
        seen.add(key)
        try:
            name = node.get("/T")
        except Exception:  # noqa: BLE001
            name = None
        if name:
            parts.append(str(name))
        try:
            node = node.get("/Parent")
        except Exception:  # noqa: BLE001
            node = None
    return ".".join(reversed(parts)) if parts else None


def iter_annotations(page):
    annots = page.get("/Annots")
    if not annots:
        return []
    try:
        annots = annots.get_object()
    except AttributeError:
        pass
    out = []
    for item in annots:
        try:
            out.append(item.get_object())
        except Exception:  # noqa: BLE001
            out.append(item)
    return out


def collect_fields(reader) -> dict:
    fields = reader.get_fields() or {}
    by_id: dict[str, dict] = {}
    radio_groups: dict[str, dict] = {}
    for name, field in fields.items():
        try:
            get = field.get
        except Exception:  # noqa: BLE001
            continue
        kids = get("/Kids")
        ft = get("/FT")
        if kids:
            if ft == "/Btn":
                radio_groups[name] = {
                    "field_id": name,
                    "type": "radio_group",
                    "options": [],
                    "pages": [],
                }
            continue
        entry: dict = {"field_id": name}
        if ft == "/Tx":
            entry["type"] = "text"
        elif ft == "/Btn":
            entry["type"] = "checkbox"
            states = field.get("/_States_")
            if isinstance(states, list):
                values = [s for s in states if s != "/Off"]
                entry["checked_value"] = values[0] if values else "/Yes"
                entry["unchecked_value"] = "/Off"
        elif ft == "/Ch":
            entry["type"] = "choice"
            options = field.get("/_States_")
            if isinstance(options, list):
                entry["options"] = [list(o)[0] if isinstance(o, list) and o else o for o in options]
        else:
            entry["type"] = f"unknown ({ft})"
        by_id[name] = entry

    for page_index, page in enumerate(reader.pages):
        for annot in iter_annotations(page):
            fid = field_id_of(annot)
            if fid in by_id:
                by_id[fid]["page"] = page_index + 1
                rect = annot.get("/Rect")
                if rect is not None:
                    by_id[fid]["rect"] = [float(x) for x in rect]
                if by_id[fid]["type"] == "checkbox":
                    # Normalize a fully qualified name when the field dictionary stores one.
                    pass
            elif fid in radio_groups:
                try:
                    normal = annot["/AP"]["/N"]
                    states = [str(k) for k in normal.keys() if str(k) != "/Off"]
                except Exception:  # noqa: BLE001
                    states = []
                if len(states) == 1:
                    group = radio_groups[fid]
                    if page_index + 1 not in group["pages"]:
                        group["pages"].append(page_index + 1)
                    rect = annot.get("/Rect")
                    group["options"].append(
                        {
                            "value": states[0],
                            "page": page_index + 1,
                            "rect": [float(x) for x in rect] if rect is not None else None,
                        }
                    )
    return {"fields": list(by_id.values()) + list(radio_groups.values())}


def cmd_info(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    fields = collect_fields(reader)
    info = {
        "file": str(args.pdf),
        "encrypted": bool(reader.is_encrypted),
        "pages": len(reader.pages),
        "metadata": {str(k): str(v) for k, v in (reader.metadata or {}).items()},
        "fields": fields["fields"],
    }
    if args.json:
        print(json.dumps(info, indent=2, ensure_ascii=False))
    else:
        print(f"pages: {info['pages']}")
        print(f"encrypted: {info['encrypted']}")
        for key, value in info["metadata"].items():
            print(f"{key}: {value}")
        print(f"form fields: {len(info['fields'])}")
    return 0


def cmd_text(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    pages = parse_pages(args.pages, len(reader.pages))
    for index in pages:
        if args.pages:
            print(f"\n--- page {index + 1} ---\n")
        page = reader.pages[index]
        if args.layout:
            try:
                text = page.extract_text(extraction_mode="layout")
            except TypeError:
                text = page.extract_text()
        else:
            text = page.extract_text()
        print(text or "")
    return 0


def cmd_merge(args) -> int:
    pypdf = require_pypdf()
    writer = pypdf.PdfWriter()
    for path in args.inputs:
        reader = pypdf.PdfReader(path)
        for page in reader.pages:
            writer.add_page(page)
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output} ({len(writer.pages)} pages)")
    return 0


def cmd_extract(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    writer = pypdf.PdfWriter()
    for index in parse_pages(args.pages, len(reader.pages)):
        writer.add_page(reader.pages[index])
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output} ({len(writer.pages)} pages)")
    return 0


def cmd_rotate(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    writer = pypdf.PdfWriter(clone_from=reader)
    for index in parse_pages(args.pages, len(writer.pages)):
        writer.pages[index].rotate(args.degrees)
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output}")
    return 0


def cmd_fields(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    payload = collect_fields(reader)
    text = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.json:
        Path(args.json).write_text(text, encoding="utf-8")
    print(text)
    return 0


def cmd_fill(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    values = json.loads(Path(args.values).read_text(encoding="utf-8"))
    if not isinstance(values, dict):
        print("error: values JSON must be an object mapping field_id to value", file=sys.stderr)
        return 2
    known = {f["field_id"]: f for f in collect_fields(reader)["fields"]}
    unknown = [key for key in values if key not in known]
    if unknown:
        print(f"error: unknown field(s): {', '.join(unknown)}", file=sys.stderr)
        return 2
    writer = pypdf.PdfWriter(clone_from=reader)
    for fid, value in values.items():
        info = known[fid]
        page_number = info.get("page")
        if not page_number:
            print(f"error: field {fid} has no page location", file=sys.stderr)
            return 2
        writer.update_page_form_field_values(
            writer.pages[page_number - 1], {fid: value}, auto_regenerate=False
        )
    try:
        writer.set_need_appearances_writer(True)
    except AttributeError:
        pass
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output}; render and inspect the filled fields")
    return 0


def cmd_watermark(args) -> int:
    pypdf = require_pypdf()
    try:
        from io import BytesIO

        from reportlab.lib.colors import Color
        from reportlab.pdfgen import canvas
    except ImportError:
        print(
            "error: watermark needs reportlab; run: python -m pip install reportlab",
            file=sys.stderr,
        )
        return 2
    reader = pypdf.PdfReader(args.pdf)
    writer = pypdf.PdfWriter(clone_from=reader)
    for page in writer.pages:
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        buffer = BytesIO()
        c = canvas.Canvas(buffer, pagesize=(width, height))
        c.saveState()
        c.setFillColor(Color(0.5, 0.5, 0.5, alpha=args.opacity))
        size = args.size or max(24, min(width, height) / 10)
        c.setFont("Helvetica", size)
        c.translate(width / 2, height / 2)
        c.rotate(args.angle)
        c.drawCentredString(0, 0, args.text)
        c.restoreState()
        c.save()
        buffer.seek(0)
        overlay = pypdf.PdfReader(buffer).pages[0]
        page.merge_page(overlay)
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output}")
    return 0


def cmd_encrypt(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    writer = pypdf.PdfWriter(clone_from=reader)
    writer.encrypt(args.password)
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output} (encrypted)")
    return 0


def cmd_decrypt(args) -> int:
    pypdf = require_pypdf()
    reader = pypdf.PdfReader(args.pdf)
    if reader.is_encrypted:
        result = reader.decrypt(args.password)
        if not result:
            print("error: password did not decrypt the document", file=sys.stderr)
            return 1
    writer = pypdf.PdfWriter(clone_from=reader)
    with open(args.output, "wb") as out:
        writer.write(out)
    print(f"wrote {args.output}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Inspect and edit PDFs with pypdf")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("info", help="metadata, page count, and form field summary")
    p.add_argument("pdf")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_info)

    p = sub.add_parser("text", help="extract text")
    p.add_argument("pdf")
    p.add_argument("--pages", help="e.g. 1-3,5")
    p.add_argument("--layout", action="store_true")
    p.set_defaults(func=cmd_text)

    p = sub.add_parser("merge", help="append PDFs in order")
    p.add_argument("output")
    p.add_argument("inputs", nargs="+")
    p.set_defaults(func=cmd_merge)

    p = sub.add_parser("extract", help="keep only the selected pages")
    p.add_argument("pdf")
    p.add_argument("output")
    p.add_argument("--pages", required=True)
    p.set_defaults(func=cmd_extract)

    p = sub.add_parser("rotate", help="rotate selected pages clockwise")
    p.add_argument("pdf")
    p.add_argument("output")
    p.add_argument("--pages", default=None)
    p.add_argument("--degrees", type=int, default=90)
    p.set_defaults(func=cmd_rotate)

    p = sub.add_parser("fields", help="dump AcroForm fields")
    p.add_argument("pdf")
    p.add_argument("--json", help="write the same JSON to this file")
    p.set_defaults(func=cmd_fields)

    p = sub.add_parser("fill", help="fill AcroForm fields from a JSON object")
    p.add_argument("pdf")
    p.add_argument("values")
    p.add_argument("output")
    p.set_defaults(func=cmd_fill)

    p = sub.add_parser("watermark", help="draw rotated text across every page")
    p.add_argument("pdf")
    p.add_argument("output")
    p.add_argument("--text", required=True)
    p.add_argument("--opacity", type=float, default=0.25)
    p.add_argument("--angle", type=float, default=45)
    p.add_argument("--size", type=float, default=None)
    p.set_defaults(func=cmd_watermark)

    p = sub.add_parser("encrypt", help="password-encrypt a PDF")
    p.add_argument("pdf")
    p.add_argument("output")
    p.add_argument("--password", required=True)
    p.set_defaults(func=cmd_encrypt)

    p = sub.add_parser("decrypt", help="write an unencrypted copy")
    p.add_argument("pdf")
    p.add_argument("output")
    p.add_argument("--password", default="")
    p.set_defaults(func=cmd_decrypt)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except Exception as error:  # noqa: BLE001 - CLI reports the reason
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
