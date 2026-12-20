# opencode-review-harness

An opencode plugin that makes a code reviewer show its work. Each finding cites claims, the harness checks each claim's evidence against the reviewed commit itself (the quote is at those lines of `head_sha`, the rule is in that file), and the finding's severity, the verdict and any follow-up issue are limited by what was verified. Unverified findings become questions for the author.

It wraps the Divisor council in `unbound-force/unbound-force`'s `review-dispatch` plugin, and is the third sibling of [`opencode-research-harness`](https://github.com/jflowers/opencode-research-harness) and [`opencode-debug-harness`](https://github.com/jflowers/opencode-debug-harness).

**Status: specification only.** See [SPEC.md](SPEC.md); its decisions (Part 4) are still open. The package registers no hooks or tools yet, so loading it changes nothing.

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
`scripts/npm-bootstrap.sh`, which also adds the trusted publisher, once
Phase 1 has something worth loading.

## Development

```bash
bun install
bun test
bun run typecheck
```
