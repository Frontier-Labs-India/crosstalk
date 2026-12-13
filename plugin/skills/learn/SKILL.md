---
name: learn
description: Review what was learned in this session and propose cross-project notes for the user to confirm
---

# Learn: propose cross-project notes

1. List candidate learnings from this session: non-obvious fixes, root causes, reusable patterns, gotchas, useful snippets. Skip anything routine or specific to this project only. Call `search_notes` for each candidate; if a note already covers it, skip it or propose `supersede_note` (your own notes only).
2. For each candidate, draft a note:
   - `kind`: `learning`, `finding` or `snippet`. Never `practice`: only the owner promotes a note to practice (the hub refuses it from a session). If a pattern is proven in more than one project, say so in the body so the owner can promote it.
   - `title`: one line that says what the note solves.
   - `body`: the problem, the fix and why it works, in a few short paragraphs or a code block.
   - `tags`: up to 10, lowercase (`a-z0-9-`), naming tools and topics rather than this project.
   - `visibility`: `linked` unless the user chooses otherwise.
3. Strip project secrets and client data from every draft: credentials, tokens, keys, internal hostnames and URLs, customer names, personal data, proprietary business details. Generalize names and paths.
4. Show all drafts to the user and ask which to publish and what to change.
5. Publish only the confirmed drafts with `publish_note`, one call each, and report the returned ids. If the hub refuses a note (for example `secret_detected`), fix the named line and show the user the revised draft before retrying.
