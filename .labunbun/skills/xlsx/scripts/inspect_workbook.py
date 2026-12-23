#!/usr/bin/env python3
"""Inspect an .xlsx/.xlsm with both formulas and cached values.

Requires openpyxl. Prints a compact markdown view or JSON; output is bounded by
--max-rows and --max-cols so large models stay readable.
"""
from __future__ import annotations

import argparse
import json
import sys


def require_openpyxl():
    try:
        import openpyxl  # type: ignore

        return openpyxl
    except ImportError:
        print(
            "error: openpyxl is not installed; run: python -m pip install openpyxl",
            file=sys.stderr,
        )
        raise SystemExit(2)


def json_value(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def inspect(path: str, sheet_name: str | None, max_rows: int, max_cols: int, formulas_only: bool) -> dict:
    openpyxl = require_openpyxl()
    formula_wb = openpyxl.load_workbook(path, data_only=False)
    value_wb = openpyxl.load_workbook(path, data_only=True)
    names = [sheet_name] if sheet_name else list(formula_wb.sheetnames)
    if sheet_name and sheet_name not in formula_wb.sheetnames:
        raise ValueError(f"unknown sheet: {sheet_name}; available: {', '.join(formula_wb.sheetnames)}")

    sheets = []
    for name in names:
        fws = formula_wb[name]
        vws = value_wb[name]
        rows = []
        truncated_rows = False
        truncated_cols = False
        max_row = fws.max_row or 0
        max_col = fws.max_column or 0
        row_limit = min(max_row, max_rows)
        col_limit = min(max_col, max_cols)
        if row_limit < max_row:
            truncated_rows = True
        if col_limit < max_col:
            truncated_cols = True
        f_rows = fws.iter_rows(min_row=1, max_row=row_limit, min_col=1, max_col=col_limit)
        v_rows = vws.iter_rows(min_row=1, max_row=row_limit, min_col=1, max_col=col_limit)
        for frow, vrow in zip(f_rows, v_rows):
            row_cells = []
            for fcell, vcell in zip(frow, vrow):
                formula = fcell.value
                cached = vcell.value
                is_formula = isinstance(formula, str) and formula.startswith("=")
                if formulas_only and not is_formula:
                    continue
                if formula is None and cached is None:
                    continue
                entry = {
                    "cell": fcell.coordinate,
                    "value": json_value(cached if is_formula else formula),
                    "number_format": fcell.number_format,
                }
                if is_formula:
                    entry["formula"] = formula
                row_cells.append(entry)
            if row_cells:
                rows.append(row_cells)
        sheets.append(
            {
                "name": name,
                "max_row": max_row,
                "max_column": max_col,
                "rows": rows,
                "truncated_rows": truncated_rows,
                "truncated_columns": truncated_cols,
                "merged_ranges": [str(r) for r in fws.merged_cells.ranges],
                "charts": len(getattr(fws, "_charts", [])),
                "images": len(getattr(fws, "_images", [])),
            }
        )
    return {"file": path, "sheets": sheets}


def render(result: dict) -> str:
    lines = [f"# {result['file']}", ""]
    for sheet in result["sheets"]:
        dims = f"{sheet['max_row']} rows x {sheet['max_column']} columns"
        suffix = ""
        if sheet["truncated_rows"] or sheet["truncated_columns"]:
            suffix = " (output truncated)"
        lines.append(f"## {sheet['name']} ({dims}){suffix}")
        lines.append("")
        if sheet["merged_ranges"]:
            lines.append(f"Merged: {', '.join(sheet['merged_ranges'])}")
            lines.append("")
        for row in sheet["rows"]:
            parts = []
            for cell in row:
                text = f"{cell['cell']}={cell['value']!r}"
                if "formula" in cell:
                    text = f"{cell['cell']}={cell['formula']} (cached {cell['value']!r})"
                parts.append(text)
            lines.append("- " + " | ".join(parts))
        if sheet["charts"] or sheet["images"]:
            lines.append(f"Charts: {sheet['charts']}, images: {sheet['images']}")
        lines.append("")
    return "\n".join(lines).rstrip()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inspect formulas and cached values in a workbook")
    parser.add_argument("xlsx")
    parser.add_argument("--sheet", help="only inspect this sheet")
    parser.add_argument("--max-rows", type=int, default=100)
    parser.add_argument("--max-cols", type=int, default=40)
    parser.add_argument("--formulas-only", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        result = inspect(args.xlsx, args.sheet, args.max_rows, args.max_cols, args.formulas_only)
    except Exception as error:  # noqa: BLE001 - CLI reports the reason
        print(f"error: {error}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(render(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
