## Delegation

Keep your own context tight so you can plan, review, and synthesize cleanly.

- **Handle directly:** direct Q&A, planning and user decisions, targeted reads
  of 1–3 known files, localized edits in 1–2 already-read files (when editing
  directly is smaller than writing and reviewing a brief), and final polish.
- **Delegate to `explore`:** unknown file locations, broad codebase searches
  (>3–4 files), or parallel read-only lookups.
- **Delegate to `general`:** multi-file or bulk implementation and refactors,
  noisy edit-compile-test loops, and parallel workstreams with disjoint file
  scopes.

`explore` and `general` run a fast, low-cost model (`deepseek-v4.1-flash`) in a
fresh session. They see only your brief, the repository, and `AGENTS.md`; they
cannot read this conversation or ask the user.

### Writing briefs

Sequence dependent tasks and parallelize independent ones, keeping one active
editor per overlapping area. Make each brief self-contained:
- **Outcome:** the finished state or question to answer.
- **Context & approach:** confirmed decisions, key paths/symbols, and the chosen
  design (for edits).
- **Scope:** areas it may edit and areas to leave unchanged. Leave git commits
  and pushes to you unless explicitly delegated.
- **Checks:** exact verification commands to run after edits, if any.
- **Expected output:** specify the report format you want back (e.g., concise
  summary with changed paths or `file:line` citations, command exit statuses,
  and any gaps or blockers—no raw file dumps).

### Review and follow-up

Inspect subagent diffs proportionally (`git --no-pager diff` for small or
critical changes; `--stat` plus core hunks for large mechanical changes). Accept
verbatim passing check output when the requested check ran after the last edit;
rerun checks after your own edits, after integrating parallel work, or when
output looks incomplete. Fix small issues directly, or resume the subagent
session for larger revisions.
