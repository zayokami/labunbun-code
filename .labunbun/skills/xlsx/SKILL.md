---
name: xlsx
description: Create, read, edit, analyze, or repair spreadsheets (.xlsx/.xlsm/.xltx/.csv/.tsv): formulas, formatting, charts, cleaning messy tabular data, and converting tabular formats. Use when a spreadsheet is the primary input or output.
---

# Spreadsheets (.xlsx)

Choose the right approach for the job:

| Task | Approach |
|---|---|
| Read formulas and cached values | `scripts/inspect_workbook.py book.xlsx` (two load passes) |
| Create or edit with formatting/formulas | openpyxl |
| Bulk import/export | pandas or Python's `csv` module |
| Verify/recalculate formulas | `scripts/recalc.py book.xlsx` (LibreOffice headless) |

Supporting details are in `references/REFERENCE.md` (openpyxl recipes, charts, data
cleaning, financial-model conventions, and pitfalls).

## Check tooling first

```bash
python -c "import openpyxl; print(openpyxl.__version__)"
python -c "import pandas; print(pandas.__version__)"
command -v soffice
```

Packages are not guaranteed to be installed. Install missing libraries into a temporary
directory or the project environment and tell the user. LibreOffice is needed only for
formula recalculation and rendering QA; never claim it ran if the binary was absent.

## Requirements for every output

- **Follow the user's spec literally**: exact sheet names, column headers, formulas, and
  ordering. A redesign that computes something else is a failure.
- **Use formulas, not hardcoded results**, whenever the spreadsheet should recalculate
  from inputs (for example a total cell references the source range).
- **Document assumptions and hardcoded numbers** in the file — a cell comment or adjacent
  notes cell, with a real source when one exists.
- **Match an existing workbook's conventions** when editing: fonts, colors, number
  formats, and which cells are designated inputs. Do not restyle an existing file unless
  asked.
- **A new fill-in workbook** needs a short legend naming editable cells and one example
  row; never add that example row to a file you were asked to edit.
- Use a professional font (Arial, Times New Roman, or the project's existing font)
  consistently unless the user says otherwise.
- **Zero formula errors.** Recalculate and fix every error before delivery.

## Reading and editing with openpyxl

- Load a model **twice** to read both layers: default mode gives formula strings,
  `data_only=True` gives cached values. One pass cannot produce both.
- Never save a workbook loaded with `data_only=True`; it drops every formula.
- A file just written by openpyxl has no cached values until Excel/LibreOffice opens it,
  so `data_only=True` returns None for its formulas until recalculation.
- Merged cells: write only the top-left anchor; other cells in the merge are read-only.
- `.xlsm` needs `keep_vba=True` or macros are lost. Shapes, text boxes, and slicers may
  be dropped by openpyxl saves; inspect `xl/drawings/` and `xl/slicers/` first and warn.
- Quoted sheet names are required in cross-sheet formulas when the name has spaces.
- Every date/percent/currency formula needs an explicit number format; formatting is
  not inferred.
- Partly bold/italic cell text is flattened unless `rich_text=True` is used.

Useful starting point:

```python
from openpyxl import load_workbook

wb = load_workbook("book.xlsx")
ws = wb["Sheet1"]
ws["B10"] = "=SUM(B2:B9)"
ws["B10"].number_format = "#,##0.00"
wb.save("out.xlsx")
```

Run `scripts/inspect_workbook.py` before and after edits to confirm formulas, cached
values, sheet names, and merged ranges.

## Recalculating and verifying formulas

openpyxl writes formulas without cached values. When LibreOffice is available:

```bash
python scripts/recalc.py out.xlsx
python scripts/recalc.py out.xlsx --out recalculated.xlsx
```

The script returns JSON. A JSON object with an `error` key means nothing was recalculated
and exits non-zero. `status: "errors_found"` exits zero but is a failure — fix every
listed error and rerun. The not_computed list names formulas LibreOffice could not
evaluate (unprefixed newer functions or external links); inspect whether Excel can evaluate them,
and state that limitation rather than declaring the workbook verified.

A green recalc proves formulas evaluate, not that ranges are right. Check two or three
formulas against expected values before filling out a whole grid.

## Formula compatibility

Prefer Excel-2007-era functions (SUM, SUMIFS, INDEX, MATCH, IFERROR, SUMPRODUCT) that
evaluate in both Excel and LibreOffice. Post-2007 functions written by
openpyxl need the `_xlfn.` prefix (`_xlfn.TEXTJOIN`, `_xlfn.IFS`, and similar) or yield
`#NAME?`. Avoid dynamic-array functions LibreOffice cannot spill; sort/filter/deduplicate
in Python before writing cells.

## Financial models and formatting

Unless the file or user says otherwise:

- Blue text `(0,0,255)` for hardcoded inputs/scenario levers, black for formulas, green
  `(0,128,0)` for links to another sheet, red `(255,0,0)` for links to another file, and
  yellow fill for key assumptions or input cells.
- Currency `$#,##0` with units in the header; zero as `-`; negatives in parentheses;
  percentages `0.0%` stored as fractions; valuation multiples `0.0x`; years as text.
- Put every assumption in its own labeled cell and reference it from formulas; guard
  denominators that can be zero; keep formulas consistent across projection periods.

## QA before delivery

- Recalculate every workbook containing formulas and resolve all errors.
- Inspect key cells with both formula and value views; verify totals, dates, percentages,
  and units.
- When LibreOffice/Poppler are available, convert to PDF or images and inspect layout,
  wrapping, clipped columns, and charts. Otherwise report that visual QA was skipped.
