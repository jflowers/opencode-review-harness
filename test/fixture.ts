import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DEFAULTS, type ReviewConfig } from "../src/config"
import { ReviewDb } from "../src/db"
import { silentLogger } from "../src/errors"
import { git } from "../src/git"
import { ReviewHarness } from "../src/harness"

export const BASE_LIMIT = `export function parseLimit(raw: string): number {
  const n = Number.parseInt(raw, 10)
  if (Number.isNaN(n)) return 50
  return n
}
`

/** The change under review: an empty limit now returns 0, which fetchPage treats as "no limit". */
export const HEAD_LIMIT = `export function parseLimit(raw: string): number {
  if (raw === "") return 0
  const n = Number.parseInt(raw, 10)
  if (Number.isNaN(n)) return 50
  return Math.min(n, 500)
}
`

/** Unchanged by the PR (pre-existing). */
export const PAGE = `import { parseLimit } from "./limit"

export function fetchPage(rows: string[], raw: string): string[] {
  const limit = parseLimit(raw)
  // a limit of 0 means no limit
  return limit === 0 ? rows : rows.slice(0, limit)
}
`

export const AGENTS = `# Conventions

- Limits must be bounded: never return every row to a client.
- Tests live next to the code they cover.
`

export const ISSUE = `Cap page sizes at 500 so a client can't ask for the whole table.`

function gitOk(dir: string, args: string[]): string {
  const r = git(dir, args)
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

export interface Repo {
  dir: string
  state: string
  base: string
  head: string
  h: ReviewHarness
  config: ReviewConfig
  write(rel: string, content: string): void
  cleanup(): void
}

export function makeRepo(overrides: Partial<ReviewConfig> = {}): Repo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-harness-repo-")))
  const state = mkdtempSync(join(tmpdir(), "review-harness-state-"))
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  write("src/limit.ts", BASE_LIMIT)
  write("src/page.ts", PAGE)
  write("AGENTS.md", AGENTS)
  gitOk(dir, ["init", "-q", "-b", "main"])
  gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"])
  gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base"])
  const base = gitOk(dir, ["rev-parse", "HEAD"])
  write("src/limit.ts", HEAD_LIMIT)
  gitOk(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "cap limits"])
  const head = gitOk(dir, ["rev-parse", "HEAD"])
  const config: ReviewConfig = { ...DEFAULTS, stateDir: state, ...overrides }
  const h = new ReviewHarness(dir, config, silentLogger, new ReviewDb(join(state, "review.sqlite")))
  return {
    dir,
    state,
    base,
    head,
    h,
    config,
    write,
    cleanup() {
      try {
        h.db.close()
      } catch {}
      rmSync(dir, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    },
  }
}

/** Evidence for the real defect: the new line in limit.ts. */
export const DEFECT_CODE = { kind: "code" as const, path: "src/limit.ts", line: 2, quote: 'if (raw === "") return 0' }
/** The pre-existing caller that turns 0 into "every row". */
export const CALLER_CODE = { kind: "code" as const, path: "src/page.ts", line: 6, quote: "return limit === 0 ? rows : rows.slice(0, limit)" }
export const RULE = { kind: "rule" as const, quote: "Limits must be bounded: never return every row to a client." }
export const SCENARIO = { given: "a request with ?limit=", when: "fetchPage runs", then: "it returns every row" }

export async function rejects(fn: () => unknown, re: RegExp): Promise<void> {
  try {
    await fn()
  } catch (e) {
    const msg = (e as Error).message
    if (!re.test(msg)) throw new Error(`rejection "${msg}" doesn't match ${re}`)
    return
  }
  throw new Error(`expected a rejection matching ${re}`)
}
