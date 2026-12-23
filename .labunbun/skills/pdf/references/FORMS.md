# Filling PDF forms

## Decision path

1. **AcroForm fields exist** → use `scripts/pdf_tool.py fields` and `fill`.
2. **Flat PDF or XFA-only form** → overlaying text annotations or drawing is the only
   reliable route without a renderer; coordinates must be verified visually.
3. **Scan with no text** → OCR or visually place values, then flatten a copy for review.

XFA forms embedded in a PDF often have no usable AcroForm field dictionary. Do not assume
pypdf can fill them; inspect with `fields` and try a renderer or ask for a flattened
version if the result does not look right.

## AcroForm workflow

```bash
python scripts/pdf_tool.py fields form.pdf --json fields.json
```

Inspect the JSON: each entry has `field_id`, `type` (`text`, `checkbox`, `choice`,
`radio_group`, `unknown`), `page`, and `rect` when locatable. Checkboxes list the
checked/unchecked export values; radio groups list allowed option values per page;
choice fields list options when the PDF exposes them.

Write values keyed by exact field ID:

```json
{
  "customer_name": "Ada Lovelace",
  "agree_terms": "/Yes",
  "country": "GB",
  "plan": "/Pro"
}
```

Fill and verify:

```bash
python scripts/pdf_tool.py fill form.pdf values.json filled.pdf
pdftoppm -png -r 120 filled.pdf check
```

Check every filled field on the rendered pages:

- Text appears inside the intended box and is not clipped.
- Checkboxes/radio buttons use the PDF's export values, not booleans, when the field
  requires named states.
- Choice/list values match the allowed option exactly.
- If the PDF viewer still shows blank fields, the appearance stream may be stale. Try a
  different viewer or regenerate appearances by flattening through LibreOffice or a
  print-to-PDF flow.

## Multi-page and repeated fields

- A field can share one name across pages; filling by page matters when fields are
  page-local. `pdf_tool.py` uses the page reported by the annotation.
- Do not invent a page number from visual position; re-run `fields` if the document
  changes.
- For radio groups, set the group field to one of its option values; do not set the
  child widget IDs separately unless the PDF's field dictionary is unusual.

## Annotation overlay fallback

If there is no fillable field dictionary, create a copy and add text annotations or draw
text at measured coordinates. Workflow:

1. Render the target pages at 100–150 DPI with `pdftoppm`.
2. Measure the entry box in pixels and convert to PDF points:
   `points = pixels * 72 / dpi`. PDF y coordinates start at the bottom-left, while
   image pixels start at the top-left, so invert y: `y_pdf = page_height_pt - y_top_pt - box_height_pt`.
3. Check that boxes do not overlap labels or other entries and that height is at least
   roughly the font size plus padding.
4. Write the annotations, render again, and compare against the original layout.
5. If the result must be read-only, flatten the overlay onto the page content and keep
   the editable copy separately.

## Limitations

- pypdf does not evaluate JavaScript, XFA, or digital signature logic; preserve existing
  signatures or tell the user that modifying a signed PDF invalidates signatures.
- Encrypted PDFs may allow reading but prohibit filling; check permissions rather than
  bypassing them.
- Mac Preview, Acrobat, and browsers can render form appearances differently. Final QA
  should mention which viewer/renderer was used.
