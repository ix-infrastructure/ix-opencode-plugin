---
name: ix-investigate
description: Deep dive into a symbol, feature, or bug. Graph-first, minimal code reads, early stopping when sufficient evidence found.
argument-hint: <symbol, feature description, or "how does X work">
---

Check `command -v ix` first. If unavailable, use Grep + Read as fallback.

## Pro check (optional)

Run once at the start:
```bash
ix briefing --format json 2>/dev/null; echo "exit=$?"
```
Read the exit code, not the wording:
- `exit=0` and a JSON object: Ix Pro is available. Use `recentDecisions` and `openBugs` from it in the **[Pro]** steps below. A field may be empty or `null`.
- non-zero exit and nothing else on stdout: Ix Pro is not installed. Without Pro, `ix` answers every Pro command with "requires Ix Pro" on stderr and exit 1. That is the normal answer, not an error: skip every **[Pro]** step and do not mention it.
- non-zero exit and a JSON error record (`{"error": ..., "message": ...}`): Pro is installed but could not answer. Skip the **[Pro]** steps and say so in one line, quoting `message`.

## Goal

Answer: *what is this, how does it connect, and what's the execution path?* Stop as soon as those three questions can be answered accurately.

## Phase 1 — Locate (always)

```bash
ix locate $ARGUMENTS --format llm
```

If multiple matches: use `--kind`, `--path`, or `--pick N` to resolve. Do not proceed until the entity is unambiguous.

If `ix locate` returns nothing: try `ix text $ARGUMENTS --limit 10 --format llm`.

## Phase 2 — Explain (always)

```bash
ix explain <resolved-symbol> --format llm
```

Extract: role, importance, caller count, callee count, confidence score.

If the resolved entity is a **class or module**, also run:
```bash
ix overview <resolved-symbol> --format llm
```
This reveals internal structure (members, sub-components) without reading source.

**Evaluate:** Is the explanation sufficient to answer the question?

**Stop if:** explain gave clear role, purpose, and connection summary → skip to Output.

## Phase 3 — Connections (run only if caller/callee detail needed)

Run only the directions you need — not both by default:

```bash
# If "who uses this" matters:
ix callers <symbol> --limit 15 --format llm

# If "what does this do internally" matters:
ix callees <symbol> --limit 15 --format llm
```

**Stop if:** you now know who uses it and what it depends on.

## Phase 4 — Trace (run only if execution flow is unclear)

```bash
ix trace <symbol> --format llm
```

One trace only. Pick the most representative direction (`--upstream` or `--downstream`) based on the question.

**Stop if:** execution path is now clear.

## Phase 5 — Code read (last resort only)

Only if the above steps leave a specific implementation question unanswered:
```bash
ix read <symbol> --format llm
```

Read **the symbol only** — never the full file. If the symbol is a class, read the specific method suspected.

**Hard limit:** One `ix read` call maximum. If still unclear after reading, surface the ambiguity to the user rather than reading more.

## Phase 6 — Design context **[Pro]**

If Pro is available and `recentDecisions` from the briefing is non-empty, check for decisions affecting this symbol:
```bash
ix decisions --topic <resolved-symbol> --format json
```
Only if ix answers `unknown command 'decisions'`, run `ix decide list --topic <resolved-symbol> --format json` instead. Never run it first, and never add `--rationale`: Ix Pro 0.2.0 has no `list` subcommand, and its `ix decide` records decisions. Report any other error, except that Ix Pro is required: then skip this step.

Include any relevant decisions in the output under **Design context**.

## Output

```
## [Symbol] — Investigation

**What it is:** [kind, file, subsystem — from graph]
**Role:** [orchestrator / boundary / helper / utility / etc.]

**Execution flow:**
[downstream: what it calls → what those call, 2 levels max]
[upstream: who calls it, top 5]

**Key connections:**
- Depends on: [top 3 callees]
- Used by: [top 3 callers with their subsystem]

**Design context:** [Pro only — relevant recorded decisions, or omit section if none]

**Evidence quality:** [strong / partial / uncertain] — [one-line reason]

**Next step:**
- [most useful follow-up based on findings]
```

If confidence < 0.7 in ix output, label those claims as `[uncertain]` and recommend `ix map` to refresh.
