---
name: learn
description: Review what was learned in this session and propose cross-project notes for the user to confirm
---

# Learn: record what this session decided, built and learned

1. Collect candidates by kind: engineering decisions; finished reusable components; design-token sets (colours, motion, typography); backend or infra patterns; tool or library choices; then learnings, findings and snippets (non-obvious fixes, root causes, gotchas). Skip anything routine or specific to this project only.
2. Call `get_slots` and `search_notes` before drafting. Reuse an existing slot (`domain/name`, lowercase `a-z0-9-`) rather than inventing a near-duplicate. If a note already covers a candidate, skip it, or supersede it with `supersede_note` if it is your own. To improve on a standard or recommended record, publish your own new version with `parent` (its id), `why_better` (what is better) and `evidence` (what you measured or observed); never edit another project's record.
3. Draft each record. Every record has `kind`, a one-line `title`, a `body` (problem, fix, why it works), up to 10 lowercase `tags`, and `visibility` (`linked` unless the user chooses otherwise). Playbook kinds also need `domain` (frontend, backend, data, infra, tooling, security, testing, docs, other; component defaults to frontend), an optional `slot`, and `meta`:
   - `decision`: `context`, `choice`, `alternatives` (`[{option, why}]`), `consequences`, `status` (proposed, accepted, superseded, deprecated), `revisit_if`.
   - `component`: `stack` (tags), `files` (`[{path, content}]`, small), `usage`, `accessibility`, optional `preview` (an escaped snippet or an https URL).
   - `design-tokens`: `tokens` with `colours` (`[{name, value, role, contrast?}]`) and `motion` (`reduced_motion`, optional `durations`, `easings`), plus optional `typography`, `spacing`, `radii`, `shadows`.
   - `pattern`: `problem`, `solution`, `code`, `when_not`.
   - `tool-choice`: `need`, `choice`, `alternatives` (strings), `versions`, `gotchas`, `last_verified` (YYYY-MM-DD).
4. Strip secrets and client data from every field: credentials, tokens, keys, internal hostnames and URLs, customer names, personal data. Generalize names and paths. Real auth code often trips the `credential-assignment` check (for example `token = ...`); rephrase that line or replace the value with a placeholder.
5. Show all drafts to the user and ask which to record and what to change.
6. Put the confirmed records in one `stage_notes` call, then make one `publish_notes` call with the `batch` and `summary` exactly as `stage_notes` returned them. The user approves the whole batch through one permission prompt; tell them never to choose "don't ask again" for `publish_notes`, which would let later batches publish without being shown. If the hub refuses a record (for example `secret_detected: records[2].body line 3`), fix that line, show the revised draft and stage again.
7. Call `report_outcome` for each standard or recommended record this session used: `adopted`, `modified`, `rejected`, `worked` or `failed`; `modified` and `rejected` need a short reason.
8. Never set `practice`, `standard` or `deprecated`: only the owner promotes or deprecates.
9. If the playbook tools are missing (an older hub), publish learnings with `publish_note`, one call each, as before.
