# PPTX reference

## Reading and inspecting

`scripts/slide_text.py` prints one block per slide in presentation order, including
titles, paragraphs, tables, chart series/categories/values, and speaker notes. It is a
content check, not a layout check; use rendered images for overflow and overlap.

## Creating with pptxgenjs (Node)

Minimal example:

```js
const pptxgen = require("pptxgenjs");
const pres = new pptxgen();
pres.layout = "LAYOUT_16x9"; // 10 x 5.625 in; LAYOUT_WIDE is 13.333 x 7.5 in
pres.title = "Quarterly review";
pres.author = "Team";

const slide = pres.addSlide();
slide.background = { color: "F7F8FA" };
slide.addText("Revenue grew 18%", {
  x: 0.6, y: 0.5, w: 8.8, h: 0.8,
  fontFace: "Calibri", fontSize: 36, bold: true, color: "1E2761",
  margin: 0, isTextBox: true,
});
slide.addText("Enterprise renewals drove the increase.", {
  x: 0.6, y: 1.5, w: 8.8, h: 0.6,
  fontFace: "Calibri", fontSize: 16, color: "333333", margin: 0, isTextBox: true,
});
slide.addChart(pres.ChartType.bar, [{ name: "Revenue", labels: ["Q1", "Q2"], values: [12, 15] }], {
  x: 0.6, y: 2.4, w: 8.8, h: 2.6,
  showTitle: true, title: "Revenue ($M)", showValue: true,
  chartColors: ["1E2761"], showLegend: false,
  catAxisLabelColor: "444444", valAxisLabelColor: "444444",
  valGridLine: { color: "D9DDE5", size: 1 }, catGridLine: { style: "none" },
});
slide.addNotes("Mention that renewals are expected to continue into Q3.");

pres.writeFile({ fileName: "deck.pptx" });
```

Gotchas:

- Set `pres.layout` before adding slides. Coordinates outside the slide are written but
  invisible, not clamped.
- Colors must be 6-digit hex without `#`; 8-digit strings can corrupt the file. Use
  `transparency` (0–100) on fills/images and `opacity` (0–1) on shadows.
- pptxgenjs mutates some option objects in place; create a fresh object for each call and
  never share shadow/options objects.
- Shadow offsets must be non-negative. Use `angle` to change direction.
- Lists: set `bullet: true` per item, never type `•`; set `breakLine: true` on all but the
  last array item; use `paraSpaceAfter` rather than `lineSpacing` for bullet spacing.
- Use one `new pptxgen()` per output file.
- `rectRadius` only applies to rounded rectangles.
- Gradient fills are not supported; use a gradient image if needed.
- Text boxes without a placeholder need `isTextBox: true` for accessibility; set
  `margin: 0` when aligning with shapes.
- Speaker notes go through `addNotes`, not a text box.
- Prefer native charts; combo charts with a secondary axis need both `valAxes` and
  `catAxes` entries. Stacked bar/column data labels must use `ctr`, `inEnd`, or `inBase`;
  `outEnd` can corrupt the file.
- `pres.company` and layout/master titles are written unescaped by pptxgenjs; escape `&`
  as `&amp;` there.
- Use safe fonts for body text (Arial, Calibri, Cambria, Times New Roman, Courier New) and
  allow slack for fonts without metric-compatible preview substitutes.

## Creating with python-pptx (Python)

```python
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Inches, Pt

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)
slide = prs.slides.add_slide(prs.slide_layouts[6])  # blank
box = slide.shapes.add_textbox(Inches(0.6), Inches(0.5), Inches(11), Inches(0.8))
frame = box.text_frame
frame.text = "Revenue grew 18%"
for paragraph in frame.paragraphs:
    for run in paragraph.runs:
        run.font.name = "Calibri"
        run.font.size = Pt(36)
        run.font.bold = True
        run.font.color.rgb = RGBColor(0x1E, 0x27, 0x61)
prs.save("deck.pptx")
```

python-pptx cannot duplicate slides, does not preserve formatting when assigning
`text_frame.text` wholesale (edit run text instead), and cannot add SVG/EMF images
everywhere. Use XML editing or template layouts for those cases.

## Structured decks and themes

A deck built on theme colors, layouts, and placeholders is easier to restyle:

1. Define one theme: heading/body fonts and a 12-color palette (dark/light pairs plus six
   accents, hyperlink and followed-link colors).
2. Build placeholders for the title, section divider, title+body, chart/commentary, and
   table. Put footers, page numbers, and logos on layouts, not individual slides.
3. Add slides by layout name, then fill placeholders by name. A misspelled placeholder
   name silently creates an unrelated text box.
4. Use theme colors (scheme colors) everywhere so a later theme change propagates.
   Chart gridlines and one-series charts may require concrete hex values; read those from
   the theme palette rather than inventing a second palette.
5. After writing, inspect the XML/theme parts and render the deck; pptxgenjs does not
   expose every theme operation directly.

## Editing existing decks and templates

Workflow:

1. Unpack safely with Python `zipfile` into a fresh directory.
2. Inspect slide order through `ppt/presentation.xml` and its relationships; inspect
   template layouts via `ppt/slideLayouts/` and `ppt/slideMasters/`.
3. Do add/delete/reorder work first, updating `[Content_Types].xml`, presentation
   relationships, and `ppt/slides/_rels/slideN.xml.rels` as needed. Clone a slide by
   copying its part and registering a new relationship/ID; do not copy the XML file alone.
4. Edit slide content. Preserve paragraph properties (`a:pPr`) and run properties
   (`a:rPr`); use `xml:space="preserve"` on text with leading or trailing spaces.
5. Remove unreferenced slides/media only after the slide list is final.
6. Repack from inside the directory with the old output removed first, or with Python
   `zipfile`. Validate relationships and XML before rendering.

Template guidance:

- Map each source section onto a matching template layout rather than stacking every
  point on one layout.
- If a template has four team cards and you have three, remove the entire fourth group
  (image + text), not just its text.
- One `<a:p>` per list item; do not merge items into one paragraph. Keep bullets inherited
  from the layout unless overriding explicitly; never type literal bullet characters.
- Legacy `.ppt` must be converted to `.pptx` first with LibreOffice if available.

## Design playbook

- One message per slide; use an executive summary up front, sections in the middle, and a
  conclusion with next steps. A live deck runs about 1.5–2 minutes per slide.
- Choose a palette specific to the topic; one color should dominate (60–70% visual
  weight), with one or two supporting tones and a sharp accent.
- Commit to one visual motif (for example rounded image frames or icon dots) and vary
  layouts: two-column, icon rows, grids, half-bleed images, stat callouts, comparison
  columns, timelines.
- Every slide needs a visual element; text-only slides are forgettable.
- Typography floors: titles 36–44 pt bold, section headers 20–24 pt bold, body 14–16 pt,
  captions 10–12 pt muted. Left-align body text; center only titles.
- Keep margins at least 0.5 in and use consistent gaps (0.3–0.5 in).
- Avoid common failure modes: repeated title-and-bullets layouts, accent lines under
  titles, decorative color bars/side stripes, default cream backgrounds, low contrast,
  text overflow, mixed styles on only one slide, and decorative filler.

## QA checklist

- `scripts/slide_text.py output.pptx` shows all expected content and no leftovers.
- `scripts/validate_pptx.py output.pptx` reports no missing parts/relationships.
- Render to PDF and page images; inspect every slide for clipping, overlap, contrast, and
  chart readability. Re-render only changed slides when iterating.
- Report any check that could not run because LibreOffice/Poppler was unavailable.
