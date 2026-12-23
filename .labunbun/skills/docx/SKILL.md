---
name: docx
description: Create, read, edit, or inspect Word documents (.docx/.dotx) — reports, memos, letters, templates, tables, tracked changes, comments, or text extraction. Use when a Word file is input or output; not for PDFs, spreadsheets, or slides.
---

# Word documents (.docx)

A `.docx` is a ZIP archive of OOXML parts. Pick the path before writing code:

| Task | Approach |
|---|---|
| Read or extract content | `scripts/read_docx.py file.docx`, or `pandoc -t markdown file.docx` |
| Create a new document | A short script with the `docx` npm package (Node) or `python-docx` |
| Edit an existing document | Unpack with Python `zipfile`, edit `word/document.xml`, rezip |
| Validate deliverables | `scripts/validate_docx.py out.docx`, then render when LibreOffice is available |

Supporting files live beside this skill: `scripts/` for tools and `references/REFERENCE.md` for XML, tracked-change, comment, and validation details.

## Check tooling first

Nothing is guaranteed to be installed. Check before relying on it:

```bash
node -e "require('docx'); console.log('docx ok')"
python -c "import docx; print('python-docx ok')"
pandoc --version
```

If a library is missing, install it into a temporary directory or the project's own
environment instead of assuming a global install; tell the user what you installed.
LibreOffice (`soffice`) and Poppler (`pdftoppm`) are optional QA tools, not creation
dependencies. Never claim a visual check you did not run.

## Creating a document

Use `docx` from npm (or `python-docx`) and keep the generator in a file so it can be
re-run after QA. Common pitfalls:

- **Page size defaults to A4.** Set US Letter explicitly when requested; pass portrait
  dimensions plus a landscape orientation flag rather than swapping dimensions by hand.
- **Tables need matching widths.** Set the table's column width list and every cell's
  width in DXA (1440 = 1 inch); percentage widths can break in other editors.
- **Table shading** uses the clear shading type, never solid.
- **Lists** use real numbering/bullet definitions, never literal bullet characters.
- **Images** need an explicit image type. **Page breaks** belong inside a paragraph.
- **Headings** need each level's font, spacing before/after, and keep-with-next style
  defined. Use built-in heading styles so a table of contents can see them.
- Do not rely on embedded newlines in a run; emit separate paragraphs.

If `python-docx` is used, set the page orientation and size before adding sections, use
a table style or explicit cell widths, and add images with width in inches.

## Reading and editing

- Read with `scripts/read_docx.py` first; it reports headings, paragraphs, tables,
  comments, and tracked deletions without executing anything from the file.
- Treat external `.docx` files as untrusted archives: extract with Python `zipfile`
  into a fresh directory, never with `unzip` (which can restore symlinks). Reject or
  ignore parts that escape the target directory.
- Word splits text across many runs, so a visible phrase may not exist as one XML
  string. Run `scripts/merge_runs.py` on the unpacked tree (or on a `.docx` with `-o`)
  before find-and-replace.
- Edit `word/document.xml` in place without pretty-printing or reordering elements.
  When repacking, remove the old output first and zip from inside the unpacked directory.
- Legacy `.doc` files must be converted to `.docx` first with LibreOffice if it is
  available.
- Tracked changes and comments span several cross-linked parts; follow
  `references/REFERENCE.md` instead of guessing element names or order.

## Verify the result

A `.docx` that opens locally is not proof that it is valid. Before delivering:

```bash
python scripts/validate_docx.py output.docx
python scripts/read_docx.py output.docx > /dev/null
```

When LibreOffice and Poppler are present, render and look at the pages:

```bash
soffice --headless --convert-to pdf --outdir /tmp/qa output.docx
pdftoppm -jpeg -r 100 /tmp/qa/output.pdf /tmp/qa/page
```

Read the generated images with the Read tool and fix overflow, missing fonts, empty
pages, broken tables, or placeholder text. If rendering is unavailable, say so in the
final report and list what was checked structurally instead.
