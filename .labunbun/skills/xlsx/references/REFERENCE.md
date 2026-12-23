# XLSX reference

## Reading a workbook

Two load passes show both layers:

```python
from openpyxl import load_workbook

formulas = load_workbook("book.xlsx", data_only=False)
values = load_workbook("book.xlsx", data_only=True)
for ws in formulas.worksheets:
    print(ws.title, ws.max_row, ws.max_column)
    for row in ws.iter_rows(min_row=1, max_row=min(ws.max_row, 20)):
        for cell in row:
            cached = values[ws.title][cell.coordinate].value
            if cell.value is not None or cached is not None:
                print(cell.coordinate, repr(cell.value), "cached:", repr(cached))
```

`scripts/inspect_workbook.py` wraps this with bounded output and JSON support. For a
quick text view of a sheet, MarkItDown-style converters can help, but they usually omit
cell coordinates and cached values — do not plan edits from them.

CSV/TSV files: use Python's `csv.reader`/`csv.writer` with explicit encoding (try UTF-8
and UTF-8 with BOM; report fallback encodings). Keep identifiers as strings when leading
zeros matter, and normalize line endings.

## Creating and editing

```python
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter

wb = Workbook()
ws = wb.active
ws.title = "Summary"
ws["A1"] = "Revenue ($mm)"
ws["A1"].font = Font(name="Arial", bold=True, color="FFFFFF")
ws["A1"].fill = PatternFill("solid", fgColor="1E2761")
ws["B2"] = 12.5
ws["B2"].number_format = "#,##0.0"
ws["B3"] = "=B2*1.08"
ws["B3"].number_format = "#,##0.0"
ws.column_dimensions["A"].width = 22
ws.freeze_panes = "A2"
wb.save("out.xlsx")
```

Editing conventions:

- Input cells in financial models: blue font `(0,0,255)`, formulas black, links to other
  sheets green `(0,128,0)`, links to other files red `(255,0,0)`, key assumptions yellow
  fill.
- Currency `$#,##0` with units in headers; zeros as `-`; negatives in parentheses;
  percentages `0.0%` stored as fractions (`0.15`, not `15`); multiples `0.0x`; years as
  text.
- Put assumptions in their own labeled cells and reference them; avoid magic numbers in
  formulas. Use consistent formulas across periods and guard zero denominators.
- Merged cells: only the top-left cell is writable.
- `.xlsm`: pass `keep_vba=True` on load; otherwise macros are dropped.
- Sheet names with spaces need quotes in formulas: `='Assumptions Inputs'!$B$5`.
- Saving an existing workbook can drop shapes, text boxes, and slicers. Check
  `xl/drawings/` for shapes and `xl/slicers/` before saving; warn the user and consider
  editing sheet XML directly for those features.
- Rich text: `load_workbook(..., rich_text=True)` preserves partial runs, but cell values
  may be `CellRichText` objects rather than plain strings.
- Invalid constructs (unclosed quote in a number format, duplicate/empty table headers,
  defined names starting with `=`) are not repaired by openpyxl and can trigger Excel
  repair prompts.

## Charts

Set explicit sizing and styling; do not rely on library defaults:

```python
from openpyxl.chart import BarChart, Reference

chart = BarChart()
chart.title = "Revenue ($mm)"
chart.y_axis.title = "USD millions"
chart.x_axis.title = "Quarter"
chart.roundedCorners = False
chart.legend.overlay = False
chart.x_axis.delete = False
chart.y_axis.delete = False
data = Reference(ws, min_col=2, min_row=1, max_row=4)
cats = Reference(ws, min_col=1, min_row=2, max_row=4)
chart.add_data(data, titles_from_data=True)
chart.set_categories(cats)
ws.add_chart(chart, "D2")
```

- On charts with axes, Excel may hide axes or overlap titles if `delete`/`overlay` flags
  are left at defaults; set them explicitly.
- With a `DateAxis`, set `chart.y_axis.crossAx = 500` to avoid Excel repair prompts.
- Prefer native charts and tables; images of charts are not editable and hide data.

## Formula compatibility with LibreOffice

- Prefer Excel-2007-era functions: `SUM`, `SUMIFS`, `INDEX`, `MATCH`, `IFERROR`,
  `SUMPRODUCT`.
- Post-2007 functions written by openpyxl must carry the `_xlfn.` prefix:
  `_xlfn.TEXTJOIN`, `_xlfn.CONCAT`, `_xlfn.IFS`, `_xlfn.SWITCH`, `_xlfn.MAXIFS`,
  `_xlfn.MINIFS`. Bare names yield `#NAME?`.
- Avoid `XLOOKUP`, `XMATCH`, `SORT`, `FILTER`, `UNIQUE`, `SEQUENCE` for cross-app
  portability unless the user requires them and can open the file in Excel. Sort, filter,
  and deduplicate in Python before writing cells.
- Missing closing parentheses can surface as unbalanced-bracket errors; too few arguments
  may only fail in Excel — keep formulas conservative and verify in the recalculated copy.

## Recalculation workflow

openpyxl saves formulas without cached values, so previewers, pandas, and
`data_only=True` loaders see None until Excel or LibreOffice recalculates.

1. Write the workbook with openpyxl; save the editable copy.
2. Run `scripts/recalc.py out.xlsx [timeout]` with LibreOffice available.
3. Read the JSON:
   - `error` key → nothing was recalculated (LibreOffice missing/timeout/unreadable file).
   - `status: "errors_found"` → `error_summary` maps each Excel error string to cell
     references. Fix formulas in the generator and rebuild; do not patch the output by
     hand.
   - `not_computed` → formulas LibreOffice could not evaluate (unsupported function,
     external workbook link, stale value). Verify in Excel or tell the user.
   - `locations_truncated: true` → more errors/locations exist than were listed; trust
     `total_errors`.
4. Use `--out recalculated.xlsx` when the deliverable must carry cached values too; the
   script copies the LibreOffice-recalculated copy.
5. Spot-check two or three formulas arithmetically. A clean recalc proves formulas
   evaluate, not that ranges reference the right cells.

## Data cleaning and conversion

- Preserve raw source files; write cleaned results to a new sheet or workbook unless
  asked to overwrite.
- Normalize headers (trim whitespace, consistent names) only when asked or when clearly
  documented; keep a mapping of renamed columns.
- Parse dates and numbers carefully; keep IDs and ZIP-like codes as text.
- Report dropped rows, merged duplicates, and assumptions rather than silently cleaning.
- For large CSVs, use Python `csv` streaming instead of loading everything with pandas
  when memory matters.

## Final QA

- Recalculate and resolve all errors; inspect `not_computed` entries.
- Use `scripts/inspect_workbook.py` on the saved file to confirm values, sheet names,
  formats, and formulas.
- Render to PDF/images with LibreOffice when available and inspect column widths, wrapped
  text, print areas, and charts.
- State which tools were unavailable and which checks were skipped.
