# opencode-review-harness — Specification

- **Status:** Draft 2026-12-20. Proposed, not accepted. Nothing is implemented. Part 4 lists the decisions that need Jay's call.
- **Target runtime:** OpenCode 1.19.0, `@opencode-ai/plugin` 1.19.0 (Bun runtime, `bun:sqlite`)
- **Siblings:** `jflowers/opencode-research-harness` (claim ledger, synthesis gate) and `jflowers/opencode-debug-harness` (hypothesis → experiment → harness-observed verdict). Same shape: plugin-enforced discipline, ledger, gate, export. Hook facts are taken from the research harness spec §3.4, which was checked against 1.19.0.
- **Wraps:** the `review-dispatch` plugin in `unbound-force/unbound-force` (`.opencode/plugins/review-dispatch/index.ts`) and the Divisor agents it dispatches. Read at `origin/main` on 2026-12-20.
- **Requires:** a git work tree that holds the reviewed head commit.

This document has four parts: **Part 1 — ADR-003**, **Part 2 — PRD**, **Part 3 — Technical specification**, **Part 4 — Decisions** (open).

---

# Part 1 — ADR-003: Plugin-enforced evidence for review findings

- **Status:** Proposed 2026-12-20

## 1. Context

The Divisor council reviews every spec and PR in the fleet. Each Divisor runs in a child session, reports through `submit_review_findings`, and `consolidate_dispatch` merges the runs and votes a verdict (`APPROVE`, `APPROVE WITH ADVISORIES`, `REQUEST CHANGES`). A finding today is:

```ts
// RunFindingSchema, review-dispatch/index.ts
{ severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW", category, description, root_cause, file: string | null, line: number | null }
```

Nothing in that shape is evidence. The reviewer asserts; nobody checks the assertion against the code. The failure modes are the ones the debug harness ADR lists, transposed to review:

- **Findings that aren't in the code.** A quoted guard that doesn't exist, a line number from a different revision, a function that was renamed two commits ago. `file`/`line` are free text.
- **Severity without a scenario.** HIGH is a feeling. Nothing requires the reviewer to say what input produces what wrong outcome.
- **Rules that don't exist.** "Violates the convention that…" with no convention behind it. The supervisor has the same gap for its own auditor (opencode-supervisor#94, FR-113: "audit findings must cite a rule that exists").
- **Pre-existing code reported as the change's fault.** `line` doesn't say whether the line is in the diff.
- **Volume over signal.** Every LOW the council emits can become a follow-up issue through `uf.address-feedback`'s FILE path. In jflowers/gh-hud, about 65 issues were filed on Dec 16–18 alone, almost all LOW test and naming follow-ups. The handful that matter (gh-hud#374, the GraphQL budget; #463, the herdr slot race; #432, unescaped repo names in REST paths) sit among them unranked.
- **No memory of being wrong.** When a finding is dismissed as a false positive, nothing records that the Divisor (or model) that raised it was wrong, so the review matrix can't learn which reviewer to trust on what.

A prompt can tell a Divisor to cite evidence. It can't make it, and it can't check the citation. The research harness showed that a gate on writes, backed by a ledger, changes behavior where instructions didn't; the debug harness showed that the strongest evidence is the one the harness observes itself.

## 2. Decision drivers

- **The harness checks, not the model.** A citation counts as evidence only if the harness confirmed it: the quoted text is at the cited lines of the reviewed commit, the cited rule text is in the cited file, the cited command output is what the harness got when it ran the command.
- **Confidence is derived, not declared.** The model proposes; the harness grades from what it verified.
- **Severity needs a scenario.** HIGH and CRITICAL need a concrete failure scenario (inputs or state → wrong result), and a verified claim behind them.
- **Unverified findings don't vanish; they change kind.** A finding the harness couldn't verify becomes a question for the author, not a defect, not a blocking vote, not an issue.
- **No change to review-dispatch to start.** The harness must work against today's `RunFindingSchema` (strict, no extra fields) so it can be tried, measured and removed without a uf release. Upstream schema changes come after it has earned them.
- **Measured.** Ship it only if it moves numbers in `unbound-force/eval-infra`: precision of findings, follow-up issues per PR, verdict stability.
- **Zero server footprint, no model calls, no side sessions.** Same constraints as the siblings. Coexist with the supervisor and review-dispatch.

## 3. Options considered

1. **Prompt and skill only** (an `evidence` section in each `divisor-*.md`). Rejected as the whole answer: nothing checks the citations, which is the problem. Kept as the companion skill.
2. **Change `review-dispatch` directly** (add `evidence[]` to `RunFindingSchema`, verify in `consolidate_dispatch`). Rejected for v1: it couples an experiment to uf's release cycle and to an 11,900-line plugin with its own spec (RD-FR-*), and it can't be A/B'd per run without a flag in that plugin. Kept as Phase 3, once the harness has shown which checks pay (D2).
3. **Extend the research harness with a review mode.** Rejected for the same reason the debug harness rejected it: the research harness is scoped to the research repo's `topics/` layout, and its evidence is about sources, not about a commit.
4. **Separate plugin, `opencode-review-harness`, loaded globally, inert until a review is opened. It adds a claim ledger the Divisors write to, gates `submit_review_findings` on cited claims, and gates verdict and issue-filing tools on what was verified.** **Proposed.**

## 4. Decision (proposed)

Build `opencode-review-harness`. It owns a per-review claim ledger and enforces it with hooks:

- `review_open` pins the review to a commit (`head_sha`, `base_sha`) and a diff. Divisor child sessions inherit it.
- Divisors record **claims** with `review_claim`: an assertion, a failure scenario, and evidence items. The harness **verifies each evidence item itself** against the pinned commit and derives the claim's confidence.
- `submit_review_findings` is gated: every finding must cite one or more claims (`[claim:<id>]` in `description`, so the strict schema is unchanged). Its severity is capped by the cited claims' confidence.
- Other Divisors (and the consolidating session) can `review_challenge_claim` with counter-evidence. Refuted claims drop out of the verdict.
- `consolidate_dispatch` and the issue-filing tools are gated on the ledger: `REQUEST CHANGES` needs a verified HIGH or CRITICAL claim; filing an issue needs a verified claim.
- At close, per-Divisor outcomes (verified, refuted, unverified) are exported as calibration data and Dewey learnings.

## 5. Consequences

- **More tool calls per review.** Each finding costs a `review_claim` before the `submit_review_findings`. That cost lands in the child sessions that today produce the noise.
- **Fewer, sharper findings.** Expected, and the point. The risk is suppressing a true finding that was hard to cite. The question path (unverified → question for the author) and the `warn` rollout (D6) exist to measure that before anything blocks.
- **Line-level evidence favors code findings.** Architecture and design findings cite rules, specs and docs more than lines. They get `rule` and `spec` evidence kinds, and a lower confidence ceiling, deliberately labeled rather than forced into fake line citations.
- **Global plugin.** Loaded everywhere, so every hook must return immediately when the session has no open review.

---

# Part 2 — PRD

## 1. Objective

Make every review finding something the author can check in under a minute: a claim pinned to the reviewed commit, with evidence the harness confirmed, a failure scenario for anything above LOW, and a confidence that says how much to trust it. Make the verdict and the follow-up issues follow only from findings like that.

## 2. Users and use

- **Divisor agents**, in child sessions of a council run, record claims and submit findings.
- **The orchestrating session** (`/uf.review-council`, `/uf.review-pr`, `/uf.unleash` spec and code review, `/uf.address-feedback`) opens the review, consolidates, and files follow-ups.
- **Jay**, reading a review on a PR, sees fewer findings, each with a checkable citation and a confidence.
- **The supervisor**, auditing those sessions, sees harness rejections as tool failures.
- **eval-infra and the review matrix**, via exported per-Divisor calibration data.

## 3. Functional requirements

### FR-O: Open and context (module `review`)

- **FR-O1** `review_open({ kind, base_sha, head_sha, pr_number?, issue_ref?, spec_paths?, mode? })` creates a review bound to the session and work tree. `kind` is `pr`, `local` or `spec` (matching review-dispatch's `input_context.kind`). The commit `head_sha` must exist in the work tree's object store; otherwise rejected with the `git fetch` to run.
- **FR-O2** The harness computes and stores the diff `base_sha..head_sha` (name-status plus hunks), and for `spec` reviews the content hashes of the spec files and, when `issue_ref` is given, the issue body (fetched once with `gh`, stored, hashed). These are the only sources evidence is verified against. The work tree's current files are not.
- **FR-O3** Child sessions created under the opening session inherit the review (`session.created`, parent chain). This covers Divisor runs dispatched by `dispatch_review_runs` and `dispatch_agent_run`.
- **FR-O4** Auto-open: when a session with no open review calls `dispatch_review_runs`, `plan_review_dispatch` or `capture_review_diff`, the harness reads the base and head from the call's input context if present, and opens a review implicitly (recorded as `opened_by: auto`). Implicit opening only happens if the args carry both SHAs; otherwise the call proceeds unharnessed and the harness logs one line (D1).
- **FR-O5** `mode` is `warn` (default for v1) or `block`. In `warn`, every gate in FR-G records its decision and appends it to the tool output, and never throws. In `block`, gates throw.

### FR-C: Claims (module `ledger`)

- **FR-C1** `review_claim({ id?, assertion, scenario?, category, evidence[], introduced? })` records or updates a claim. `id` is assigned (`c1`, `c2`, …) when omitted, and reusing an `id` updates the claim and keeps its history.
  - `assertion`: one falsifiable sentence about the reviewed commit.
  - `scenario`: `{ given, when, then }`, a concrete failure scenario. Required for a claim that will back a finding above LOW (FR-F3).
  - `category`: free text, carried to the finding.
- **FR-C2** Evidence items, each `{ kind, …, relation: "supports" | "contradicts" }`:

  | kind | fields | harness check |
  |---|---|---|
  | `code` | `path`, `line` or `lines: [a,b]`, `quote` | `git show <head_sha>:<path>`; the whitespace-normalized `quote` occurs within `lines` (± `quoteSlack`, default 3 lines). Records whether those lines are inside a diff hunk (`introduced`) or not (`pre-existing`). |
  | `diff` | `path`, `hunk_quote` | The quote occurs in the stored diff for `path`, on added or removed lines. |
  | `rule` | `path`, `quote` | The quote occurs in `<head_sha>:<path>`, or in a configured rule source (`AGENTS.md`, `.specify/memory/constitution.md`, `CONTRIBUTING.md`, review-matrix-listed convention files). |
  | `spec` | `path`, `quote` | The quote occurs in a stored spec file (FR-O2). |
  | `issue` | `quote` | The quote occurs in the stored issue body (FR-O2). |
  | `run` | `cmd` | Phase 2 (FR-P). |
  | `tool` | `tool: "gaze" \| "ripwire" \| "vibe-check"`, `query` | Phase 2 (FR-P). |
  | `ref` | `locator`, `observation` | Not checked. URLs, other repos, learnings. Recorded as given. |

- **FR-C3** Each evidence item gets `check: verified | failed | unchecked`, with the reason for `failed` (no such path at head, quote not found, found at line 212 not 140). A failed check doesn't reject the call; it is reported in the tool output with the corrected locator when the quote was found elsewhere in the same file.
- **FR-C4** **Derived confidence**, from supporting evidence only:
  - `verified`: at least one `verified` item of kind `code`, `diff`, `run` or `tool`.
  - `likely`: at least one `verified` item of kind `rule`, `spec` or `issue`, and no verified kind from the line above.
  - `speculative`: everything else (only `ref`, only failed or unchecked items).

  A verified item with `relation: contradicts` caps the claim at `likely` and is shown on the claim. The model never sets confidence directly.
- **FR-C5** `introduced` is derived from the `code` evidence (FR-C2), not taken from the model. A model-supplied value that disagrees is recorded and flagged.
- **FR-C6** `review_challenge_claim({ id, counter_evidence[], new_status: "refuted" | "contested" })`. Counter-evidence is checked by the same rules. `refuted` requires at least one verified counter item. `contested` keeps the claim but caps it at `likely`. Never deletes; history is kept, as in the research harness's FR-L4.
- **FR-C7** Corroboration: two claims from different Divisor runs whose verified `code` evidence overlaps (same path, overlapping lines) and whose categories match are linked as `corroborates`. Shown in `review_status` and used for ordering (FR-G4). This replaces the prompt-level "treat their findings as corroborating evidence" in `divisor-adversary.md`.

### FR-F: Finding gate (module `findings`)

- **FR-F1** Applies to `submit_review_findings` in a session bound to an open review.
- **FR-F2** Each finding's `description` must contain at least one `[claim:<id>]` tag that resolves to a claim in this review that isn't `refuted`. Findings without one: `warn` mode appends "no claim cited" to the output; `block` mode rejects the whole call, naming each uncited finding by index and title, with the `review_claim` call to make.
- **FR-F3** Severity caps by the strongest cited claim:

  | cited claim | max severity | also requires |
  |---|---|---|
  | `verified` | CRITICAL | `scenario` for HIGH and CRITICAL |
  | `likely` | MEDIUM | — |
  | `speculative` | LOW, rendered as a **question** (FR-G3) | — |

  In `block` mode an over-cap finding is rejected with the cap and the reason. In `warn` mode it is accepted and the harness records `capped_severity` for the consolidation gate.
- **FR-F4** `file` and `line` on the finding must match a `code` or `diff` evidence locator of a cited claim when they are set. A mismatch is reported (the claim's locator is the one the harness checked).
- **FR-F5** Because `RunFindingSchema` is strict, the harness changes nothing in the submitted args. Everything it derives lives in the ledger, keyed by the child session and the finding's index.

### FR-G: Verdict and follow-up gates (module `gate`)

- **FR-G1** `consolidate_dispatch` (and `finalize_review_dispatch`) in a bound session: the harness computes the **evidence verdict** from the ledger:
  - `REQUEST CHANGES` only if at least one non-refuted `verified` claim backs a HIGH or CRITICAL finding.
  - `APPROVE WITH ADVISORIES` if any non-refuted claim at `likely` or above backs a finding.
  - otherwise `APPROVE`, with questions listed.
- **FR-G2** If review-dispatch's verdict is stricter than the evidence verdict, `warn` mode appends the difference and the claims involved. `block` mode rejects the consolidation with the list of findings to re-cite, challenge or downgrade. The harness never makes a verdict stricter than review-dispatch's.
- **FR-G3** **Questions.** Findings backed only by `speculative` claims are rendered by `render_review_findings` as questions for the author under their own heading (`tool.execute.after` rewrites the rendered body). They never vote and never become issues.
- **FR-G4** **Ordering.** Rendered findings are ordered by severity, then confidence, then corroboration count, so the three that matter come first.
- **FR-G5** **Issue filing.** `file_feedback_issue` and the FILE path of `post_feedback_replies` (uf.address-feedback): each filed item must cite a `verified` claim, or a `likely` claim at MEDIUM or above. Items below that bar are collected into **one** batched issue per PR ("Review follow-ups for #N", a checklist) when `batchLowFollowUps` is on (D5), or dropped from filing with a note in `warn` mode.

### FR-P: Harness-run evidence (module `probe`, Phase 2)

- **FR-P1** `review_probe({ cmd, expect })` runs a read-only command (test, script) against a **temporary worktree at `head_sha`** (never the session's work tree; nothing to reset) and records the outcome as `run` evidence. `expect` is `fails` / `passes` / `{ outputMatches }`, as in the debug harness's prediction. Bounded output, `log_ref` for the rest.
- **FR-P2** `tool` evidence: the harness runs Gaze (CRAP and coverage for a function), ripwire (blast radius and flags for a path) or vibe-check against the temporary worktree and records the result. A claim like "this function is high-risk and untested" is then `verified` by measurement. This is where ideas 3 and 4 (risk in spec review, tests before changes to risky code) attach (Part 4, D9).
- **FR-P3** Runs are serialized per work tree, with a timeout, and never write to the session's tree.

### FR-R: Record, calibration and export (module `export`)

- **FR-R1** Every review keeps its claims, evidence checks, findings-to-claims links, challenges and gate decisions in the state DB.
- **FR-R2** `review_close` (also on the opening session's idle after consolidation) writes a report `<state>/reports/<date>-<repo>-<pr|sha>.md`: claims by confidence, findings with their citations, questions, gate decisions, and in `warn` mode what `block` mode would have rejected.
- **FR-R3** **Calibration record** per Divisor run: agent, model, claims made, verified, likely, speculative, refuted by challenge, and (once the PR merges or closes) findings the author dismissed. Written as JSONL to `<state>/calibration.jsonl` for eval-infra.
- **FR-R4** If the work tree has a Dewey vault, refuted claims are exported as learnings tagged `review-false-positive`, with the Divisor, the category, and the counter-evidence, so the next review of similar code has the precedent. Same frontmatter format as the siblings.

### FR-S: Context (module `status`)

- **FR-S1** In bound child sessions, a ≤5-line status header via `experimental.chat.messages.transform`: pinned head, claims by confidence, findings submitted and uncited, mode.
- **FR-S2** `review_status()` returns the full table with ready-to-paste `[claim:<id>]` tags, as `ledger_status` does.
- **FR-S3** `experimental.session.compacting` pushes the claim table. Never sets `prompt`.

## 4. Non-functional requirements

- **Inert by default.** No open review for the session → every hook returns after one map lookup.
- **No model calls, no side sessions.** All checks are git object reads and string matches (Phase 2 adds subprocess runs in a temporary worktree).
- **Pinned to the commit.** Evidence is checked against `head_sha` objects, never against the work tree, so a checkout that moves during a review can't change a verdict.
- **Fail open on internal errors.** A harness bug logs and lets the call through. Only deliberate gate decisions throw, and only in `block` mode.
- **Bounded.** Quote checks read at most `maxFileBytes` (default 2 MB) per file; the stored diff is capped and truncation is recorded.
- **Every rejection names the fix**: which finding, which claim, the corrected locator if the quote was found elsewhere, the exact call.

## 5. Out of scope (v1)

- Changing `RunFindingSchema` or any review-dispatch tool (Phase 3, D2).
- Semantic verification of the assertion itself. The harness verifies that the evidence exists where cited, not that the reasoning from it is right. Challenges and the author cover that.
- Reviews of non-git content.
- GitHub review comments made outside the uf commands.

---

# Part 3 — Technical specification

## 3.1 Repository layout

```text
opencode-review-harness/
├── package.json              # "@opencode-ai/plugin": "1.19.0"
├── src/
│   ├── index.ts              # entry: double-load guard, config, compose hooks
│   ├── config.ts             # options + <worktree>/.opencode/review-harness.json + defaults
│   ├── shared-state.ts       # globalThis registry (copied from siblings, D7 there)
│   ├── args.ts               # JSON-string arg decoding + schema check (debug harness §3.13)
│   ├── db.ts                 # bun:sqlite schema
│   ├── modules/
│   │   ├── review.ts         # review_open, auto-open, inheritance, review_close
│   │   ├── git-pin.ts        # object reads at head_sha, diff store, hunk membership
│   │   ├── verify.ts         # evidence checks per kind, quote normalization
│   │   ├── ledger.ts         # claims, challenges, corroboration, derived confidence
│   │   ├── findings.ts       # submit_review_findings gate
│   │   ├── gate.ts           # consolidation and issue-filing gates
│   │   ├── render.ts         # questions section, ordering (tool.execute.after)
│   │   ├── probe.ts          # Phase 2: temp worktree, run/tool evidence
│   │   ├── status.ts         # header, review_status, compaction
│   │   └── export.ts         # report, calibration.jsonl, Dewey learnings
│   └── util/{normalize,tool-output,claim-tags}.ts
├── skills/review-evidence/SKILL.md
├── supervisor/review-evidence.md
└── test/
```

Registers its tools and the skill from the plugin, as the siblings now do. Loaded globally from `~/.config/opencode/opencode.jsonc` as an exact npm pin (`opencode-review-harness@<version>`), bumped by gh-hud toolkit rollouts.

## 3.2 Configuration

```jsonc
{
  "stateDir": "~/.local/share/opencode-review-harness",
  "mode": "warn",                         // "warn" | "block"; per-repo override in .opencode/review-harness.json
  "quoteSlack": 3,                        // lines either side of a cited line
  "minQuoteChars": 12,                    // shorter quotes are 'unchecked' (too easy to match by accident)
  "maxFileBytes": 2097152,
  "ruleSources": ["AGENTS.md", ".specify/memory/constitution.md", "CONTRIBUTING.md"],
  "severityCaps": { "verified": "CRITICAL", "likely": "MEDIUM", "speculative": "LOW" },
  "scenarioRequiredFrom": "HIGH",
  "batchLowFollowUps": true,
  "gatedTools": {
    "findings": ["submit_review_findings"],
    "consolidate": ["consolidate_dispatch", "finalize_review_dispatch"],
    "render": ["render_review_findings"],
    "file": ["file_feedback_issue", "post_feedback_replies"],
    "autoOpen": ["dispatch_review_runs", "plan_review_dispatch", "capture_review_diff"]
  },
  "probe": { "enabled": false, "timeoutSec": 600, "tools": { "gaze": "gaze", "ripwire": "ripwire", "vibe-check": "vibe-check" } },
  "dewey": { "learningsDir": ".uf/dewey/learnings", "tag": "review-false-positive" },
  "ignoreSessionTitlePrefixes": ["supervisor-audit @", "supervisor-repair @"]
}
```

Tool names live in config, not code, so a review-dispatch rename is a config change.

## 3.3 Data model (`db.ts`)

One `review.sqlite` under `stateDir` (WAL, `busy_timeout = 2000`), as the debug harness built it: tables keep a JSON `data` column beside the indexed keys.

```sql
CREATE TABLE reviews (
  id          TEXT PRIMARY KEY,        -- <yyyymmdd>-<repo>-<pr|short sha>
  worktree    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('pr','local','spec')),
  base_sha    TEXT NOT NULL,
  head_sha    TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('warn','block')),
  state       TEXT NOT NULL CHECK (state IN ('open','consolidated','closed')),
  data        TEXT NOT NULL,           -- pr_number, issue_ref, spec hashes, diff summary, opened_by
  created_at  TEXT NOT NULL
);
CREATE TABLE sessions (session_id TEXT PRIMARY KEY, review_id TEXT NOT NULL, agent TEXT, run_id TEXT);
CREATE TABLE claims (
  review_id   TEXT NOT NULL,
  id          TEXT NOT NULL,           -- c1, c2, ...
  session_id  TEXT NOT NULL,           -- the Divisor run that made it
  status      TEXT NOT NULL CHECK (status IN ('open','contested','refuted')),
  confidence  TEXT NOT NULL CHECK (confidence IN ('verified','likely','speculative')),
  introduced  INTEGER,                 -- 1 in diff, 0 pre-existing, NULL unknown
  data        TEXT NOT NULL,           -- assertion, scenario, category, evidence[] with checks
  PRIMARY KEY (review_id, id)
);
CREATE TABLE findings (
  review_id   TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  idx         INTEGER NOT NULL,        -- position in the submission
  data        TEXT NOT NULL,           -- the submitted finding, cited ids, capped_severity, gate result
  PRIMARY KEY (review_id, session_id, idx)
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, review_id TEXT NOT NULL, session_id TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- open | claim | check | challenge | submit | gate | render | file | close
  data TEXT NOT NULL, at TEXT NOT NULL
);
CREATE UNIQUE INDEX one_open_review_per_session ON sessions(session_id);
```

Stored diffs and fetched issue bodies go to `<stateDir>/<review-id>/` as files.

## 3.4 Verification (`verify.ts`, `git-pin.ts`)

- **Object reads.** `git cat-file -p <head_sha>:<path>` (cached per review). Never the work tree.
- **Normalization.** Collapse runs of whitespace, strip trailing whitespace, ignore a leading `+`/`-`/` ` diff marker in quotes, keep case and punctuation. Quotes shorter than `minQuoteChars` after normalization are `unchecked`.
- **Line windows.** Find the quote's start line(s) in the file; `verified` if any occurrence starts within `[line - quoteSlack, line_end + quoteSlack]`. If it occurs elsewhere only, `failed` with "found at line N". Multiple occurrences inside the window are fine.
- **Hunk membership.** From the stored diff's `@@ -a,b +c,d @@` headers: a cited line in an added or changed range of the new side is `introduced`.
- **Rule and spec sources.** Same quote match over the whole file, no line window.
- **Caching.** File contents and hunk maps per `(head_sha, path)` for the life of the review.

## 3.5 Gates (`findings.ts`, `gate.ts`, `render.ts`)

- **Findings** (`tool.execute.before` on `submit_review_findings`): parse `[claim:<id>]` tags from each `description` (`util/claim-tags.ts`; tags inside fenced code are ignored), resolve, apply FR-F2 to FR-F4, record. `block` throws `[review-harness] …` naming each failing finding.
- **Consolidation** (`tool.execute.before` on `consolidate_dispatch`/`finalize_review_dispatch`): compute the evidence verdict (FR-G1). The harness doesn't parse review-dispatch's payload to change it; in `block` mode it throws before consolidation if review-dispatch would vote stricter than the evidence allows, which it learns from the run verdicts recorded on `dispatch_review_runs`' `tool.execute.after` metadata (to verify: §3.7).
- **Render** (`tool.execute.after` on `render_review_findings`): move question findings under a "Questions for the author" heading, reorder per FR-G4, append each finding's confidence and claim locator. Works on whichever output shape is present (`util/tool-output.ts`).
- **Filing** (`tool.execute.before` on the filing tools): FR-G5. Batching rewrites the args to drop below-bar items and appends one checklist issue to the call. Args mutated in `before` reach plugin tools on 1.19.0 (verified by the research harness and the supervisor's arg repair). Injected args are published per callID on the shared state for the supervisor's auditor, as the research harness does (its §3.8 rule 6).

## 3.6 Hooks

| Hook | Use |
|---|---|
| `tool` | `review_open`, `review_claim`, `review_challenge_claim`, `review_status`, `review_close`; Phase 2 `review_probe`. |
| `tool.execute.before` | Auto-open; findings, consolidation and filing gates. |
| `tool.execute.after` | Render rewrite; record `dispatch_review_runs` metadata (run ids, agents, per-run verdicts) for the consolidation gate. |
| `event` | `session.created`: inherit the parent's review; ignore supervisor side sessions (registry first, title prefix fallback). `session.idle` on the opening session after consolidation: close. |
| `experimental.chat.messages.transform` | Status header (FR-S1). |
| `experimental.session.compacting` | Claim table (FR-S3). |
| `shell.env` | `REVIEW_HARNESS_REVIEW`, `REVIEW_HARNESS_HEAD`. |
| `dispose` | Close DB, release load record. |

## 3.7 To verify during implementation

1. **Divisor child sessions carry `parentID` back to the dispatching session.** `review-dispatch/index.ts` doesn't create sessions with `client.session.create` directly that a grep finds; dispatch may go through the `invoke-agent` plugin. Inheritance (FR-O3) depends on the parent chain. If it isn't there, bind by matching the child's first prompt to the dispatch's prompt hash, or ask uf to pass `parentID` (one-line change).
2. **`submit_review_findings` runs in the child session's process**, so `tool.execute.before` sees it. It stores findings in a module-level `Map` keyed by `sessionID`, so it must be the same process; confirm with a live run.
3. **Which tool output carries the per-run verdicts**, so the consolidation gate can compare without parsing review-dispatch internals. If none does, Phase 1 runs the consolidation gate in `warn` only.
4. **Hook order with the supervisor's arg repair** on the filing tools (same check as the research harness's §3.8 rule 5).
5. **Edit-tool shapes don't matter here.** The harness gates tool calls, not file writes.

## 3.8 Coexistence

- **review-dispatch:** read-only observer except for (a) throwing in `block` mode and (b) the render and filing rewrites. No dependency on its internals beyond tool names (config) and the `head_sha` in input contexts. If review-dispatch isn't loaded, the harness has nothing to gate and stays inert.
- **Supervisor:** same rules as the siblings (double-load guard on `globalThis[Symbol.for("opencode-review-harness.shared-state")]`, ignore side sessions, publish injected args). Add `supervisor/review-evidence.md`: checks that a Divisor didn't paraphrase a quote to make it fail, didn't cite a claim that doesn't support the finding, and didn't route around a rejection by dropping `file`/`line`.
- **Research and debug harnesses:** independent; rejections compose.

## 3.9 Agents, skill, directive

- **`skills/review-evidence/SKILL.md`**, the method for any Divisor: claim first, then finding; how to pick a quote that is distinctive and short; when a claim is a question; how to write a `scenario`; how to challenge another run's claim.
- **Divisor prompts** (uf repo, small PR): each `divisor-*.md` gets one paragraph pointing at the skill and the `[claim:<id>]` convention. This is the only uf change in Phase 1, and it is harmless without the plugin (the tags are just text).

## 3.10 Tests (`bun test`)

- `verify.test.ts` (temp git repos): quote at line, within slack, outside slack ("found at N"), absent; quote in a file changed after `head_sha` checked against the pinned version; hunk membership on add, modify and delete; short-quote `unchecked`; diff-marker stripping.
- `ledger.test.ts`: derived confidence table (FR-C4) row by row; contradicting evidence caps at `likely`; challenge to `refuted` needs verified counter-evidence; corroboration across runs.
- `findings.test.ts`: uncited finding in `warn` and `block`; severity caps; HIGH without scenario; file/line mismatch; tags in code fences ignored.
- `gate.test.ts`: evidence verdict table; `block` rejects a stricter consolidation; never loosens; filing bar and batching.
- `render.test.ts`: questions section and ordering on both output shapes.
- `inert.test.ts`: no review → no work (timing assertion as in the debug harness NFR).
- `double-load.test.ts`.
- **End-to-end fixture:** a small repo with one real defect and two plausible non-defects. Three simulated Divisor runs submit findings through the tool API: a verified HIGH with scenario on the defect, a `likely` MEDIUM citing a rule, a speculative claim with a misquoted line (fails, becomes a question), and a challenge that refutes one. The expected verdict is `REQUEST CHANGES` on the one verified HIGH, with one batched follow-up issue.

## 3.11 Measurement (eval-infra)

Run the same PR set through the council with the harness off, in `warn`, and in `block`:

| Metric | Source | Target to keep going |
|---|---|---|
| Finding precision (author-accepted ÷ raised) | PR outcomes, `uf.address-feedback` decisions | up |
| Follow-up issues filed per PR | `file_feedback_issue` calls | down substantially (the gh-hud Dec 16–18 volume is the baseline) |
| True positives lost (accepted findings in "off" that `block` would have rejected) | `warn`-mode would-reject log | near zero |
| Verdict flips on re-run (same head) | repeated dispatch | down |
| Added tokens and wall time per review | run metadata | bounded (set after the first runs) |

## 3.12 Rollout

1. Create the public repo `jflowers/opencode-review-harness` (public for npm provenance, like the siblings), push this spec, and onboard it to `jflowers/ship` (`repos.yaml`, `npm-release.yml`, `deps-automerge.yml`, settings). The first npm version is bootstrapped with ship's `scripts/npm-bootstrap.sh` once Phase 1 has something to load; only then does it get a gh-hud toolkit entry and a pin in `opencode.jsonc`.
2. **Phase 1:** review, git-pin, verify, ledger, findings gate, render, status, report. `warn` only. Skill plus the one-paragraph Divisor prompt PR in uf. Dogfood on gh-hud and unbound-force PRs; collect calibration JSONL.
3. Run the eval-infra comparison (§3.11). Turn on `block` per repo where `warn` data shows few lost true positives.
4. **Phase 2:** challenges by the consolidating session, filing gate and batching, `review_probe`, `tool` evidence (Gaze, ripwire, vibe-check), Dewey export of refuted claims, the supervisor directive.
5. **Phase 3:** propose upstream to review-dispatch: optional `claims[]` on `RunFindingSchema`, verdict computed from evidence, risk signals from `tool` evidence feeding `risk_augmentation`. Retire the parts of the harness that move upstream.
6. Extract the shared core with the two siblings (`shared-state`, `tool-output`, `args`, status injection, Dewey writer) once all three have run for a few weeks.

## 3.13 Phase 1 as built

Phase 1 follows the Part 4 recommendations (marked in bold there) and differs from the text above in these places. Each was settled by reading `review-dispatch` (`.opencode/plugins/review-dispatch/index.ts`, `.opencode/lib/agent-executor.ts`) rather than guessed.

**§3.7 answers.**

1. Divisor runs are created by `client.session.create({ body: { parentID, title: "<agent> @ <model>…" } })` in `agent-executor.ts`, so `session.created` carries the parent and inheritance works as specified. The run's agent and model come from the title.
2. `submit_review_findings` runs in the child session in the same process, so `tool.execute.before` sees each run's findings.
3. No tool output carries per-run verdicts. The consolidation gate is a note in Phase 1: the evidence verdict and the findings that couldn't back a stricter one are appended to `consolidate_dispatch` / `finalize_review_dispatch` output. It never throws, in either mode.

**Differences.**

- **Auto-open reads `dispatch_review_runs` only**, from `session_metadata.input_context` (kinds `pr` and `local`, both SHAs present) and `mode` `code` or `specs`. Triage and feedback dispatches, and issue contexts, don't open a review. `plan_review_dispatch` and `capture_review_diff` don't carry SHAs in a stable place, so they're left out.
- **The diff** is `dispatch_review_runs`' `diff_path` (the immutable diff the Divisors see), copied into the review's state directory; `git diff base head` when it's absent.
- **Issue text** for `issue` evidence is the dispatch's `issue_content` (or `review_open`'s `issue_text`), not fetched with `gh`.
- **Uncommitted local reviews** (`input_context.uncommitted: true`) can't be pinned to `head_sha`: evidence is checked against the work tree, and the review, the header and the report say so.
- **Render is a note, not a rewrite.** `render_review_findings` returns JSON that becomes the posted review body, so Phase 1 appends a note after it (each finding's evidence and what it counts as, and which ones should be questions) and leaves the JSON untouched. Reordering and moving speculative findings into a questions section happen in Phase 2, in `block` mode, once the note's matching has been checked on real reviews.
- **`block` mode gates `submit_review_findings` only**: the whole submission is rejected, naming each finding's problem, so the run can fix and resubmit. Consolidation stays a note (see 3 above).
- **Challenges** are open to any session bound to the review, not just the consolidating one.
- **Closing** happens on `session.idle` of the session that opened the review, once it has consolidated, or with `review_close`. Calibration is one JSONL line per run (agent and model) at `<stateDir>/calibration.jsonl`.
- **Not in Phase 1:** the filing gate and batching (FR-G5, FR-G6), probes, `tool` and `run` evidence, the Dewey export, the supervisor directive. The end-to-end test in §3.10 therefore stops at the verdict and the report, not the batched follow-up issue.
- **Tests** are grouped as `verify.test.ts` (quotes, diff parsing, every evidence kind), `ledger.test.ts` (confidence, tags, caps, verdict) and `harness.test.ts` (the end-to-end fixture through the plugin hooks, refutation, `block` mode, pinning to head, uncommitted reviews, path escapes, inertness, side sessions, double load, config).

---

# Part 4 — Decisions (open)

Recommendations are in **bold**. None are accepted yet.

| # | Question | Recommendation | Why |
|---|---|---|---|
| D1 | How a review opens: explicit `review_open` in the uf commands, auto-open on `dispatch_review_runs`, or both | **Both.** Auto-open when the args carry both SHAs; explicit call in the commands as the reliable path. | Auto-open lets Phase 1 ship with no uf command change; the explicit call removes the dependency on arg shapes. |
| D2 | Cite claims in `description` text (`[claim:<id>]`) or add a field to `RunFindingSchema` | **Text tags in v1; schema field in Phase 3.** | The schema is strict and owned by uf. Text tags work today, degrade to plain text without the plugin, and match the research harness's `[claim:<id>]`. |
| D3 | Severity caps (verified → any; likely → MEDIUM; speculative → LOW as a question) | **As proposed**, with HIGH and above needing a scenario. | Ties severity to something checkable without banning design findings, which land at `likely` through `rule` and `spec` evidence. |
| D4 | What happens to unverified findings | **Rendered as questions for the author; never vote, never filed.** | Dropping them loses true positives that were hard to cite; keeping them as defects is today's noise. A question is honest about the evidence. |
| D5 | Below-bar follow-ups: drop, or batch into one issue per PR | **Batch.** | Keeps the information without 15–20 issues per PR. One checklist issue is easy to close in bulk. |
| D6 | Default mode | **`warn` everywhere first; `block` per repo after the eval-infra comparison.** | Same rollout as the research ratchet (its D7): measure what blocking would cost before it costs anything. |
| D7 | Is a misplaced quote (found, wrong line) `failed` or auto-corrected | **`failed`, with the correct line in the message.** | The reviewer resubmits with the right locator. Auto-correcting would hide how often reviewers cite the wrong revision, which is calibration data. |
| D8 | Pre-existing code: may a finding on a pre-existing line block? | **No. `introduced: false` claims can back advisories and questions only**, unless the diff changes a caller of that line (a `diff` evidence item on the caller). | Stops old debt from blocking unrelated PRs, while still recording it. |
| D9 | Bring ripwire, Gaze and vibe-check in as `tool` evidence (Phase 2), or keep them separate | **Bring them in.** | It is the cheapest way to make "risky and untested" a verified claim, and it is the hook for the risk-in-spec-review and tests-before-changes ideas. |
| D10 | Repo and loading | **Public `jflowers/opencode-review-harness`, published to npm through `jflowers/ship`, pinned in `opencode.jsonc` and tracked by gh-hud's toolkit; loaded globally, inert until a review opens.** | Same as the siblings (public for provenance); reviews happen in every fleet repo. |
