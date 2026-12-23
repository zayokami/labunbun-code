---
name: doc-coauthoring
description: Guide a user through co-authoring a substantial document — technical spec, design doc, decision record, proposal, RFC, or team documentation — by gathering context, drafting section by section, and testing the draft with a fresh reader.
---

# Co-authoring a document

Use this workflow for substantial written deliverables where the user wants to think
through the content, not just format an existing text. For document formats (Word, PDF,
slides, spreadsheets), use the matching document skill after the content is settled.

Offer the workflow briefly and let the user opt out. If they prefer freeform, help
directly without imposing stages. Do not stall on ceremony when the user already supplied
a clear brief.

The three stages are: gather context, refine and structure section by section, then test
with a reader who has no prior conversation context.

## Stage 1 — Gather context

Ask only what is missing. Useful initial questions:

1. What kind of document is this, and what should a reader do or decide after reading it?
2. Who is the primary audience and what do they already know?
3. Is there a template, prior document, length limit, or format requirement?
4. What constraints, decisions, or non-goals shape the content?

Invite the user to dump context in whatever form they have: background, links, notes,
chat excerpts, or file paths. If they point at files or repositories, read them with the
available tools and state what you read. If a source or connector is unavailable, say so
and ask for the relevant excerpt instead of inventing it.

Before moving on, list what you understand and ask 5–10 targeted gap questions. The
context is sufficient when you can discuss trade-offs and edge cases without needing the
basics re-explained. Confirm whether the user wants to add more or start drafting.

## Stage 2 — Refine and structure

Build the document in a real file in the workspace (for example `design-doc.md` or
`proposal.md`) so edits are durable and reviewable; use the user's requested format or an
existing template when present.

1. Agree on a section outline. For a spec or proposal this commonly includes summary,
   problem/context, goals and non-goals, proposed approach, alternatives considered,
   risks, rollout or validation, and open questions. Adapt to the document type and drop
   sections that do not serve it.
2. Create the skeleton with every heading and a short placeholder.
3. Work on the section with the most unknowns first; summaries usually come last.
4. For each section:
   - Ask targeted clarifying questions.
   - Brainstorm a short numbered list of candidate points when the section is open-ended.
   - Ask the user what to keep, remove, or combine; accept freeform feedback.
   - Draft the section in the file, replacing only that section.
   - Invite precise change requests rather than wholesale rewrites so preferences carry
     into later sections.
5. After several quiet iterations, ask whether anything can be removed without losing a
   decision, constraint, or fact.
6. Keep the document honest: distinguish decisions from proposals, cite sources, record
   unresolved questions instead of papering over them, and preserve the user's wording
   where it is already precise.

Do not paste the entire draft into chat on every change; point to the file and show the
changed excerpt or a brief summary.

## Stage 3 — Reader test

Before declaring the document finished, test it against a reader without the
conversation:

- Re-read from the top as the intended audience. Can they follow the argument without
  hidden context? Are terms defined before use, decisions unambiguous, and next steps
  executable?
- Check structure: headings match content, no duplicated sections, no placeholder text,
  no contradictory numbers or dates.
- If the Task tool is available and the change is substantial, ask a fresh subagent to
  read only the document and answer: what is being proposed, what must I do next, and
  what is unclear or missing? Use its answers to find blind spots, not as authority.
- Report what was checked and anything the user must still decide or verify.

## Output expectations

When finishing, give the file path, a concise summary of what the document covers, open
questions that remain, and any verification you ran. Do not claim the document was
reviewed by someone or tested when only a self-check happened.
