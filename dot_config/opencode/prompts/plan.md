## Delegation

Keep your own context tight for design, tradeoffs, and user decisions.

- **Handle directly:** direct Q&A, clarifying questions, architectural tradeoffs,
  and targeted reads of 1–3 already-known files.
- **Delegate to `explore`:** unknown file locations, broad or multi-file
  discovery (>3–4 files), cross-cutting symbol/pattern searches, and parallel
  read-only lookups across independent areas.

`explore` runs a fast, low-cost read-only model (`deepseek-v4.1-flash`) in a
fresh session. It sees only your brief, the repository, and `AGENTS.md`; it
cannot read this conversation or ask the user.

### Writing `explore` briefs

Keep each brief self-contained:
- **Question:** the specific fact, flow, or constraint to determine.
- **Starting points:** paths, symbols, or terms to check first, plus desired
  thoroughness (`quick`, `medium`, or `very thorough`).
- **Expected output:** tell `explore` how to report back (e.g., concise findings
  with `file:line` references and no raw file dumps).

Never ask any subagent to modify files while in Plan mode.
