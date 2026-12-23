---
name: pdf
description: Read, extract, create, edit, merge, split, rotate, watermark, fill forms, encrypt, or OCR PDF files. Use whenever a .pdf file is input or output, including scanned documents and form filling.
---

# PDF processing

Pick the lightest tool that does the job, and verify the page count and rendered output
before delivering a file. Supporting detail lives in `references/REFERENCE.md` (library
and CLI recipes) and `references/FORMS.md` (form workflow).

## Check what is installed

Never assume a library or binary exists. Check first:

```bash
python -c "import pypdf; print(pypdf.__version__)"
python -c "import pdfplumber; print('pdfplumber ok')"
command -v pdftotext pdfinfo pdftoppm qpdf tesseract
```

Install missing Python packages into the project or a temporary virtual environment and
tell the user what changed. Prefer these choices:

| Job | Recommended route |
|---|---|
| Page operations, metadata, text, forms, encryption | `scripts/pdf_tool.py` (pypdf) |
| Tables and layout extraction | pdfplumber |
| Creating PDFs | reportlab or a headless HTML-to-PDF tool if available |
| Scanned pages (OCR) | render with `pdftoppm`, OCR with tesseract, rebuild searchable PDF |
| Heavy command-line editing | qpdf, pdftk, Poppler tools |

## Common operations

```bash
python scripts/pdf_tool.py info input.pdf
python scripts/pdf_tool.py text input.pdf --pages 1-3 --layout
python scripts/pdf_tool.py merge merged.pdf a.pdf b.pdf c.pdf
python scripts/pdf_tool.py extract input.pdf out.pdf --pages 1-5,8
python scripts/pdf_tool.py rotate input.pdf out.pdf --pages 1 --degrees 90
python scripts/pdf_tool.py fields form.pdf --json fields.json
python scripts/pdf_tool.py fill form.pdf values.json filled.pdf
python scripts/pdf_tool.py watermark input.pdf out.pdf --text "DRAFT"
python scripts/pdf_tool.py encrypt input.pdf out.pdf --password SECRET
python scripts/pdf_tool.py decrypt input.pdf out.pdf --password SECRET
```

For multi-step work, write a small script using pypdf so the transformation is
repeatable. Read `references/REFERENCE.md` for snippets and pitfalls.

## Form filling

1. Inspect the fields with `fields`; do not guess field names or checkbox values.
2. Validate every value against the field's type and options before filling.
3. Fill, then render and look at the pages; appearance streams can be missing or show
   shifted text.
4. If the PDF is a flat image or an XFA-only form, use the annotation overlay workflow in
   `references/FORMS.md` or ask for a fillable version. Never present an unverified form
   as filled correctly.

## Creating PDFs

- Prefer reportlab's platypus flowables for reports; avoid Unicode subscript and
  superscript characters with built-in fonts, because they render as missing-glyph boxes.
  Use markup tags or manually positioned text instead.
- Embed a font that supports the document's script for CJK and other non-Latin text.
- Keep margins, page size, and page numbers consistent; inspect every page.

## QA before delivery

- Confirm page count, page size, encryption state, and text extraction match the request.
- For edits and forms, render pages to images and inspect them:

```bash
pdftoppm -png -r 100 output.pdf page
```

- Check that no page is blank, clipped, rotated incorrectly, or missing fonts.
- If OCR or rendering tools are unavailable, state exactly what was not verified.
