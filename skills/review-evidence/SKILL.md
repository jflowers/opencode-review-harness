---
name: review-evidence
description: How to report review findings under opencode-review-harness — record a claim with checkable evidence first (review_claim), quote the code exactly at the cited lines, give a failure scenario for HIGH and CRITICAL, then cite the claim as [claim:<id>] in the finding. Load this skill whenever you review a change (a Divisor run, /uf.review-council, /uf.review-pr) and the review_claim tool is available.
---

# Review evidence

```
read the change → review_claim (assertion, scenario, evidence) → check the confidence it reports → submit_review_findings with [claim:<id>] in each description
```

The harness checks your evidence itself, against the **reviewed commit** (not your view of the files), and decides each claim's confidence. You don't set confidence; you earn it.

| confidence | when | a finding citing it can be |
|---|---|---|
| verified | a `code` or `diff` quote was found where you cited it | any severity (HIGH and CRITICAL also need a scenario) |
| likely | only a `rule`, `spec` or `issue` quote was found | at most MEDIUM |
| speculative | nothing could be checked | a LOW question for the author |

## 1. One claim per thing you'd defend

A claim is one falsifiable sentence about the change: "`parseLimit` returns 0 for an empty string, and `fetchPage` treats 0 as no limit." Not "error handling could be better."

- `category`: the same category the finding will use.
- `scenario` (`given` / `when` / `then`): the concrete failure. "Given a request with `?limit=`, when `fetchPage` runs, then it loads every row." Required for HIGH and CRITICAL. If you can't write one, the finding isn't HIGH.

## 2. Evidence the harness can check

- **`code`**: `path`, `line` (or `lines: [first, last]`) and a `quote` copied exactly from that place. A distinctive line or two; at least 12 characters. The quote may start up to 3 lines from the cited line. Whitespace differences don't matter; paraphrases do.
- **`diff`**: a `quote` from the added or removed lines of `path` in the diff.
- **`rule`**: a `quote` from the rule you say is broken, with the file's `path` (default: AGENTS.md, the constitution, CONTRIBUTING.md). No quote, no rule.
- **`spec`** / **`issue`**: a `quote` from the spec file, or from the issue the change is for. Use these when the finding is "the change doesn't do what was asked."
- **`ref`**: anything else (a URL, another repo). Recorded, not checked: on its own it leaves the claim speculative.
- `relation: "contradicts"` for evidence against your own claim. Include it when you have it; it caps the claim at likely, which is honest.

The tool answers with each item's check. When a quote is found elsewhere ("quote is at line 212, not 140"), fix the line and call `review_claim` again with the same `id`.

## 3. Changed code versus old code

The harness records whether the cited lines are in the diff. A claim about code the change didn't touch can back an advisory or a question, never a blocking finding. If old code breaks *because of* the change, cite the changed line (a `diff` quote) as well as the old one.

## 4. Submitting findings

Put `[claim:<id>]` in each finding's `description` (more than one is fine). Use the same `file` and `line` as the claim's `code` evidence. A finding that cites no claim, cites a refuted one, or is more severe than its claims support is reported back to you (and rejected in block mode), naming the fix.

## 5. Disagreeing with another run

If another Divisor's claim is wrong, `review_challenge_claim` it with counter-evidence: `refuted` needs at least one counter item the harness verifies (the guard is at `path:line`, quoted); `contested` keeps the claim but caps it at likely. `review_status` lists the claims and which ones corroborate each other.
