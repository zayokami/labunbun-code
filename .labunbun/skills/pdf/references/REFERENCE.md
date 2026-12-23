# PDF reference

## Choosing a tool

| Need | Tool | Notes |
|---|---|---|
| Pages, metadata, text, forms, rotate, merge, encrypt | pypdf | Pure Python, no system binary |
| Tables and text with coordinates | pdfplumber | Built on pdfminer; slower but precise |
| New PDFs, vector graphics, text flow | reportlab | Platypus flowables for multi-page reports |
| Text/layout extraction CLI | pdftotext | `-layout` keeps columns; `-f`/`-l` select pages |
| Render pages | pdftoppm | `-png`, `-jpeg`, `-r` for DPI; zero-pads page numbers |
| Inspect page boxes | pdfinfo | Page size, rotation, encryption |
| Structural edits | qpdf | Linearize, decrypt, split, merge, rotate |
| OCR | tesseract | Rasterize first, then OCR to text or searchable PDF |

Check installations before writing scripts; install into a project or temporary venv and
mention it. Never claim OCR or visual QA ran if the binary was absent.

## pypdf recipes

Read metadata and pages:

```python
from pypdf import PdfReader

reader = PdfReader("in.pdf")
print(len(reader.pages), reader.is_encrypted, reader.metadata)
text = "\n".join((page.extract_text() or "") for page in reader.pages)
```

Merge, split, rotate, crop:

```python
from pypdf import PdfReader, PdfWriter

writer = PdfWriter()
for path in ["a.pdf", "b.pdf"]:
    for page in PdfReader(path).pages:
        writer.add_page(page)
writer.write("merged.pdf")

reader = PdfReader("input.pdf")
writer = PdfWriter(clone_from=reader)
page = writer.pages[0]
page.rotate(90)               # clockwise degrees (use -90 for counter-clockwise)
page.mediabox.upper_right = (612, 792)   # crop box in PDF points (1/72 inch)
writer.write("output.pdf")
```

Encryption and decryption:

```python
writer = PdfWriter(clone_from=PdfReader("in.pdf"))
writer.encrypt("user-password", owner_password="owner-password", algorithm="AES-256")
with open("encrypted.pdf", "wb") as out:
    writer.write(out)

reader = PdfReader("encrypted.pdf")
if reader.is_encrypted and not reader.decrypt("password"):
    raise SystemExit("wrong password")
```

Notes:

- Wrong passwords raise or return 0 depending on pypdf version; check explicitly.
- Some PDFs have owner-password restrictions only; respect them and tell the user if the
  file refuses an operation.
- Extracted text order follows the content stream, not always reading order. Use layout
  mode or pdfplumber coordinates when order matters.

## pdfplumber: tables and layout

```python
import pdfplumber

with pdfplumber.open("report.pdf") as pdf:
    for number, page in enumerate(pdf.pages, start=1):
        print(f"--- page {number} ---")
        print(page.extract_text() or "")
        for table in page.extract_tables():
            for row in table:
                print(row)
```

- `extract_tables()` may split one visual table across pages; merge rows yourself and
  validate headers.
- Be careful converting messy tables directly to pandas; clean shapes, types, and
  duplicate headers first and report assumptions.

## reportlab: creating PDFs

```python
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, PageBreak, Table

styles = getSampleStyleSheet()
doc = SimpleDocTemplate("report.pdf", pagesize=letter,
                        leftMargin=0.75 * inch, rightMargin=0.75 * inch,
                        topMargin=0.75 * inch, bottomMargin=0.75 * inch)
story = [
    Paragraph("Report title", styles["Title"]),
    Spacer(1, 12),
    Paragraph("Body paragraph.", styles["Normal"]),
    PageBreak(),
    Paragraph("Second page", styles["Heading1"]),
    Paragraph("Water is H<sub>2</sub>O and area is cm<super>2</super>.", styles["Normal"]),
]
doc.build(story)
```

Gotchas:

- Do not use Unicode subscript/superscript characters with built-in Type1 fonts; they
  render as missing-glyph boxes. Use `<sub>` and `<super>` tags or adjust baseline.
- Register a TrueType font with `pdfmetrics.registerFont` and a `TTFont` for CJK and
  other non-Latin scripts; built-in Helvetica/Times do not cover them.
- Escape user text before embedding it in Paragraph markup (`&`, `<`, `>`).
- Use `Table` with explicit column widths and `repeatRows=1` for multi-page tables.

## CLI recipes

```bash
pdfinfo input.pdf
pdftotext -layout input.pdf - | head -100
pdftotext -f 2 -l 4 input.pdf -
pdftoppm -jpeg -r 120 input.pdf page
qpdf --empty --pages a.pdf b.pdf -- merged.pdf
qpdf input.pdf --pages . 1-5 -- part1.pdf
qpdf --rotate=+90:1 input.pdf rotated.pdf
```

## Watermarks

`scripts/pdf_tool.py watermark` overlays rotated text with reportlab. For an image or a
logo, build a transparent one-page overlay PDF and merge it onto each page with pypdf
`page.merge_page(overlay)`. Keep opacity low and check that the watermark does not
obscure form fields or footers.

## OCR for scanned PDFs

1. Check whether `page.extract_text()` is empty or nearly empty; do not OCR digital
   PDFs that already have a text layer.
2. Render pages at 200–300 DPI:
   `pdftoppm -r 200 -png scanned.pdf page`.
3. Run tesseract with the right language packs:
   `tesseract page-1.png page-1 -l eng --psm 3`.
4. Prefer creating a searchable PDF with `tesseract page-1.png out -l eng pdf` or an
   OCRmyPDF installation if present. Keep the original page images.
5. Review OCR output for table structure and low-confidence words; never silently fix
   numbers or names.

## Final checks

- Page count, dimensions, rotation, encryption, and metadata match the request.
- Render to images and inspect at least the changed pages and the first/last page.
- Confirm no blank pages, clipped text, missing glyphs, or watermark collisions.
- State which tools were absent and therefore which checks were skipped.
