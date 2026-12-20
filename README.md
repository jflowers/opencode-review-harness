# opencode-review-harness

An opencode plugin that makes a code reviewer show its work. Each finding cites claims, the harness checks each claim's evidence against the reviewed commit itself (the quote is at those lines of `head_sha`, the rule is in that file), and the finding's severity, the verdict and any follow-up issue are limited by what was verified. Unverified findings become questions for the author.

It wraps the Divisor council in `unbound-force/unbound-force`'s `review-dispatch` plugin, and is the third sibling of [`opencode-research-harness`](https://github.com/jflowers/opencode-research-harness) and [`opencode-debug-harness`](https://github.com/jflowers/opencode-debug-harness).

**Status: Phase 1, `warn` mode.** See [SPEC.md](SPEC.md), and §3.13 for how Phase 1 differs from it. Without a review open the plugin does nothing.

## What it does

- **Opens a review** when `dispatch_review_runs` starts a code or spec review of a PR or local change (or with `review_open`), pinned to the base and head SHAs. Each Divisor run is a child session and joins the review.
- **Claims.** A Divisor records a claim with `review_claim`: an assertion, a failure scenario and evidence (`code`, `diff`, `rule`, `spec`, `issue`, `ref`). The harness checks every quote at the cited place in the reviewed commit, and sets the claim's confidence itself: `verified`, `likely` or `speculative`. `review_challenge_claim` refutes or contests another run's claim with counter-evidence.
- **Findings gate.** Each finding passed to `submit_review_findings` should cite `[claim:<id>]`. The harness records what each finding can count as: blocking (verified, HIGH or above, with a scenario, on changed code), advisory, or a question for the author. In `warn` mode problems are reported back to the run; in `block` mode the submission is rejected.
- **Verdict note.** After consolidation, the harness appends the verdict the evidence supports, and which HIGH/CRITICAL findings lacked the evidence to block. After `render_review_findings` it appends which findings to post as questions.
- **Record.** A report per review, and per-run calibration lines in `~/.local/share/opencode-review-harness/calibration.jsonl`.

The `review-evidence` skill, shipped with the package, tells reviewers how to work with it.

## Configuration

Plugin options, over `<worktree>/.opencode/review-harness.json`, over the defaults in [`src/config.ts`](src/config.ts). The usual ones: `mode` (`warn` or `block`), `quoteSlack` (lines a quote may be off by, default 3), `minQuoteChars` (12), `severityCaps`, `ruleSources`.

## Releasing

Releases go through [`jflowers/ship`](https://github.com/jflowers/ship)'s shared
npm workflow, the same one the other opencode plugins use, so the pipeline
is fixed in one place. To release:

1. Make sure CI passed on `main`. There is no version bump: `package.json`
   holds `0.0.0-development`, and the release sets the version from the tag.
2. Dispatch the Publish workflow with the tag (don't push tags yourself):

   ```bash
   gh workflow run publish.yml -f tag=vX.Y.Z
   ```

ship's preflight checks the tag (semver, new, newer than the last), that CI
passed on `main`, and that there are unreleased commits, then creates the
tag. The package is published to npm with provenance through trusted
publishing (no token) and the GitHub release is created with generated
notes. A version already on npm is skipped, so a re-run is safe.

npm trusts `publish.yml` by name: renaming it breaks publishing until the
trusted publisher on npmjs.com is updated.

The package isn't on npm yet. Its first version is published with ship's
`scripts/npm-bootstrap.sh`, which also adds the trusted publisher.

## Development

```bash
bun install
bun test
bun run typecheck
```
