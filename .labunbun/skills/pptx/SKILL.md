---
name: pptx
description: Create, read, edit, or inspect PowerPoint presentations (.pptx/.potx) — slide decks, pitch decks, templates, speaker notes, charts, tables, and text extraction. Use whenever a presentation file is input or output.
---

# Presentations (.pptx)

A `.pptx` is a ZIP archive of OOXML parts. Choose the path first:

| Task | Approach |
|---|---|
| Read or extract a deck | `scripts/slide_text.py deck.pptx` (stdlib), or unzip and inspect XML |
| Create a new deck | A script using pptxgenjs (Node) or python-pptx |
| Edit or build from a template | Unpack with Python `zipfile`, edit slide XML/relations, rezip |
| Validate | `scripts/validate_pptx.py out.pptx`, then render with LibreOffice |

Supporting detail is in `references/REFERENCE.md`: generator snippets, template editing,
structured themes, design guidance, and QA checklists.

## Check tooling first

```bash
node -e "require('pptxgenjs'); console.log('pptxgenjs ok')"
python -c "import pptx; print('python-pptx ok')"
command -v soffice
```

Libraries are not guaranteed to be installed. Install into a temporary directory or the
project's environment when missing and tell the user. LibreOffice is optional for QA.
Never claim a visual check that did not run.

## Reading and inspecting

Run `scripts/slide_text.py deck.pptx` for slide order, titles, body text, tables, chart
series values, and speaker notes. Use it for content QA and to grep for leftover
placeholders (TODO, Lorem ipsum, xxx, [insert) before delivery.

## Creating a deck

Use pptxgenjs or python-pptx and keep the generator script so QA changes can be rebuilt.
Critical pitfalls:

- **Set the slide size before adding slides.** pptxgenjs defaults to 10 × 5.625 inches;
  pass a wide layout explicitly when you want 16:9. Shapes outside the canvas are silently
  clipped.
- **Colors are hex strings without `#` or alpha.** Eight-digit color strings corrupt files;
  use the library's transparency option instead.
- **Do not share mutable option objects across calls** in pptxgenjs; it mutates some
  options in place.
- **Use real bullets**, never literal bullet characters, and set line breaks correctly.
- **Speaker notes** go in the notes API, not in a slide text box.
- **Prefer native charts and tables** over images when PowerPoint can edit them. Label
  charts, set axis/title/legend options explicitly, and verify stacked/combination charts.
- **Every text box needs a text-box flag** in pptxgenjs when it is not a placeholder; set
  `margin: 0` when text must align with shapes or icons.
- **No overflow:** titles 36–44 pt, body 14–16 pt, captions 10–12 pt; split dense slides
  instead of shrinking below the floor.

## Editing existing decks and templates

- Treat the file as untrusted: unpack with Python `zipfile`, reject paths escaping the
  directory, and never execute embedded macros or scripts.
- Do structural changes (add, delete, reorder slides) before editing content. Adding or
  removing slides must update `ppt/presentation.xml`, its relationships, and content
  types; do not just copy an XML file.
- Edit slide text in `ppt/slides/slideN.xml`. Assign run text rather than replacing a
  whole text frame when you need to preserve per-run formatting.
- For template-derived decks, read the layouts and mapping in `references/REFERENCE.md`;
  do not regenerate a template from scratch.
- Legacy `.ppt` must be converted to `.pptx` first if LibreOffice is available.

## Content and design

Write the narrative before styling: decide the audience, whether the deck is live or a
pre-read, and the single message of each slide. Use a simple arc (main message, evidence
or sections, conclusion/next steps) scaled to the deck length.

Pick one palette and one visual motif, vary layouts rather than repeating one template,
give every slide a visual element (chart, table, diagram, icon, or image), and keep
contrast strong. Avoid accent lines under titles, decorative side stripes, default warm
cream backgrounds, centered body text, and repeated title-and-bullets slides. Full design
rules and palette examples are in `references/REFERENCE.md`.

## QA before delivery

```bash
python scripts/slide_text.py output.pptx
python scripts/validate_pptx.py output.pptx
```

- Check for missing text, typos, wrong order, leftover placeholders, and notes.
- Render to images when LibreOffice and Poppler are available:

```bash
soffice --headless --convert-to pdf --outdir /tmp/qa output.pptx
pdftoppm -jpeg -r 100 /tmp/qa/output.pdf /tmp/qa/slide
```

- Inspect rendered slides for overflow, overlap, clipping, low contrast, and broken charts.
- Report exactly which checks ran and which were skipped because a tool was absent.
