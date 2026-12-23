# DOCX reference

This file holds the details that would make `SKILL.md` expensive if included on every invocation.

## The package layout

A `.docx` is an OPC ZIP archive:

- `[Content_Types].xml` maps extensions and part names to content types.
- `_rels/.rels` points at `word/document.xml` and document properties.
- `word/document.xml` holds the body, paragraphs, runs, tables, sections.
- `word/styles.xml`, `word/numbering.xml`, `word/theme/theme1.xml` carry formatting definitions.
- `word/headerN.xml`, `word/footerN.xml`, `word/footnotes.xml`, `word/endnotes.xml` are optional.
- `word/comments.xml`, `word/commentsExtended.xml`, `word/commentsIds.xml`,
  `word/commentsExtensible.xml`, and `word/people.xml` hold modern comments.
- `word/media/` holds embedded images.

Never extract an untrusted archive with a symlink-restoring tool. Python `zipfile`
extracts regular files; still reject entries containing `..` or absolute paths before
writing anywhere.

## Creating with docx-js (npm)

Minimal generator:

```js
const fs = require("node:fs");
const {
  Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell,
  WidthType, ShadingType, AlignmentType,
} = require("docx");

const doc = new Document({
  styles: {
    default: {
      document: { run: { font: "Calibri", size: 22 } },
      heading1: {
        run: { font: "Calibri", size: 32, bold: true, color: "1F3864" },
        paragraph: { spacing: { before: 240, after: 120 }, keepNext: true },
      },
    },
  },
  sections: [{
    properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
    children: [
      new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Report title")] }),
      new Paragraph({ children: [new TextRun("Body text.")] }),
    ],
  }],
});
Packer.toBuffer(doc).then((buf) => fs.writeFileSync("out.docx", buf));
```

Gotchas:

- Page size defaults to A4. US Letter is 12240 × 15840 DXA (1440 DXA = 1 inch).
- Landscape: pass the portrait width/height and set `orientation: PageOrientation.LANDSCAPE`.
- Tables: set both `columnWidths` and each cell `width` with `WidthType.DXA`; percentage
  widths render inconsistently in Google Docs and other editors.
- Shading: `ShadingType.CLEAR` with a fill; `SOLID` can render black.
- Lists: define a `numbering` config with `LevelFormat.BULLET`; do not type `•`.
- Images: `ImageRun` requires `type` (`"png"`, `"jpg"`, ...).
- `PageBreak` is a child of `Paragraph`, never a top-level section child.
- Never put `\n` in a `TextRun`; emit separate paragraphs.
- Headings: configure every level used with font, spacing `before`/`after`, and
  `keepNext: true`; built-in heading styles have no font by default.
- TOC: headings must use built-in `HeadingLevel.*` styles.
- Right-aligned dot leaders: use `PositionalTab` with a dot leader, not padded periods.

## Editing existing documents

```bash
python - <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    zf.extractall("unpacked")
PY
```

Then:

1. Run `python scripts/merge_runs.py unpacked/` so fragmented runs become contiguous.
2. Edit `unpacked/word/document.xml` in place. Do not pretty-print or reorder elements
   unless the schema order is being respected; OOXML element order is significant.
3. Repack from inside the folder and remove the old output first:

```bash
(cd unpacked && rm -f ../out.docx && zip -XrDy ../out.docx .)
```

Or repack with Python `zipfile` walking files sorted, excluding directory entries.

## Tracked changes

- Insertions wrap runs in `<w:ins w:id="..." w:author="..." w:date="...">`.
- Deletions wrap runs in `<w:del ...>` and the text element inside is `<w:delText>`, not
  `<w:t>`.
- Deleting a paragraph mark means adding `<w:del .../>` inside `<w:pPr><w:rPr>` plus
  wrapping every run in `<w:del>`; the `<w:del/>` must come before the other `rPr`
  children in schema order.
- Validate that every changed text is inside an insertion/deletion wrapper when the task
  asks for redlining. Accepting changes by stripping deleted text can leave emptied
  numbered paragraphs behind; check paragraph joins in the XML.

## Comments

Comments need cross-links in six places: `comments.xml`, `commentsExtended.xml`,
`commentsIds.xml`, `commentsExtensible.xml`, `word/_rels/document.xml.rels`, and
`[Content_Types].xml`. Comment IDs must be unique. Anchors in `document.xml` are:

```xml
<w:commentRangeStart w:id="0"/>
<w:r><w:t>affected text</w:t></w:r>
<w:commentRangeEnd w:id="0"/>
<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="0"/></w:r>
```

Add the parts and relationships carefully; an orphaned comment part is ignored by Word.

## Legacy .doc and templates

- Convert `.doc` to `.docx` with LibreOffice before editing.
- `.dotx` templates unpack and repack the same way; keep the `.dotx` extension on output.
- A template-derived document must preserve its styles, numbering, theme, and section
  properties; edit content parts rather than regenerating the file from scratch.

## QA checklist

- `scripts/validate_docx.py` passes with no XML errors or missing relationship targets.
- `scripts/read_docx.py` shows the expected headings, text, tables, and comments.
- Render to PDF and inspect page images when LibreOffice and Poppler are available.
- Check for overflow, missing glyphs (especially CJK and symbols), placeholder text,
  broken table widths, and empty pages.
- Report exactly which checks ran; an unavailable renderer is an unverified visual claim.
