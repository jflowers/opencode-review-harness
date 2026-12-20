import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Hooks } from "@opencode-ai/plugin"
import { createHarness, server } from "../src/index"
import { harnessSharedState } from "../src/shared-state"
import { CALLER_CODE, DEFECT_CODE, ISSUE, makeRepo, RULE, rejects, type Repo, SCENARIO } from "./fixture"

setDefaultTimeout(60_000)

const PARENT = "ses_parent"
const GUARD = "ses_divisor_guard"
const ARCH = "ses_divisor_arch"

let repo: Repo
afterEach(() => {
  repo?.cleanup()
  harnessSharedState().loadsByDirectory.clear()
})

type Tools = NonNullable<Hooks["tool"]>
const ctx = (sessionID: string) => ({ sessionID, messageID: "m", agent: "a", directory: repo.dir, worktree: repo.dir, abort: new AbortController().signal, metadata() {}, ask: async () => {} }) as never

async function call(hooks: Hooks, name: string, sessionID: string, args: unknown): Promise<string> {
  return (await (hooks.tool as Tools)[name]!.execute(args as never, ctx(sessionID))) as string
}

let callSeq = 0
/** Runs a gated tool through before/after the way opencode does; returns the output text the model sees. */
async function runTool(hooks: Hooks, tool: string, sessionID: string, args: Record<string, unknown>, output = "ok"): Promise<string> {
  const callID = `call_${++callSeq}`
  await hooks["tool.execute.before"]!({ tool, sessionID, callID }, { args })
  const out = { title: "", output, metadata: {} }
  await hooks["tool.execute.after"]!({ tool, sessionID, callID, args }, out)
  return out.output
}

async function created(hooks: Hooks, id: string, parentID: string, title: string) {
  await hooks.event!({ event: { type: "session.created", properties: { info: { id, parentID, title } } } as never })
}

function dispatchArgs(r: Repo, extra: Record<string, unknown> = {}) {
  return {
    mode: "code",
    command: "/review-council",
    issue_content: ISSUE,
    session_metadata: { input_context: { kind: "pr", pr_number: 42, base_ref: "main", base_sha: r.base, head_ref: "feat", head_sha: r.head } },
    ...extra,
  }
}

const finding = (severity: string, description: string, file = "src/limit.ts", line = 2) => ({ severity, category: "correctness", description, root_cause: "r", file, line })

test("end to end: auto-open, inherit, claims, gate notes, challenge, consolidation, render note, close", async () => {
  repo = makeRepo()
  const hooks = createHarness(repo.h)

  // Dispatch auto-opens a review pinned to the PR's SHAs.
  const dispatched = await runTool(hooks, "dispatch_review_runs", PARENT, dispatchArgs(repo))
  expect(dispatched).toContain("Review ")
  expect(dispatched).toContain("opened for")
  const review = repo.h.active(PARENT)!
  expect(review).toMatchObject({ headSha: repo.head, baseSha: repo.base, prNumber: 42, openedBy: "auto", diffFiles: 1, hasIssue: true })

  // Divisor runs are child sessions; they inherit the review and get the header.
  await created(hooks, GUARD, PARENT, "divisor-guard @ anthropic/claude (high)")
  await created(hooks, ARCH, PARENT, "divisor-architect @ openai/gpt")
  expect(repo.h.db.binding(GUARD)).toMatchObject({ reviewId: review.id, agent: "divisor-guard", model: "anthropic/claude" })
  const msgs = [{ info: { sessionID: GUARD }, parts: [] }]
  await hooks["experimental.chat.messages.transform"]!({} as never, { messages: msgs } as never)
  expect(JSON.stringify(msgs[1])).toContain("[review-harness] review")

  // A verified claim on the new line, with a scenario.
  const c1 = await call(hooks, "review_claim", GUARD, {
    assertion: "parseLimit returns 0 for an empty limit, which fetchPage treats as no limit",
    scenario: SCENARIO,
    category: "correctness",
    evidence: [DEFECT_CODE, CALLER_CODE, RULE],
  })
  expect(c1).toContain("[claim:c1] recorded: confidence verified")
  expect(c1).toContain("src/limit.ts:2 (supports): verified, in the diff")
  expect(c1).toContain("src/page.ts:6 (supports): verified, pre-existing")

  // A claim with a wrong line: the harness says where the quote really is.
  const c2 = await call(hooks, "review_claim", ARCH, {
    assertion: "The cap of 500 is a magic number that should be a named constant",
    category: "maintainability",
    evidence: [{ kind: "code", path: "src/limit.ts", line: 30, quote: "return Math.min(n, 500)" }],
  })
  expect(c2).toContain("confidence speculative")
  expect(c2).toContain("quote is at line 5 of src/limit.ts, not 30")
  // Fix the line, same id.
  expect(await call(hooks, "review_claim", ARCH, { id: "c2", assertion: "The cap of 500 is a magic number that should be a named constant", category: "maintainability", evidence: [{ kind: "code", path: "src/limit.ts", line: 5, quote: "return Math.min(n, 500)" }] })).toContain("[claim:c2] recorded: confidence verified")
  // Another run can't overwrite it.
  expect(await call(hooks, "review_claim", GUARD, { id: "c2", assertion: "hijacking someone else's claim", category: "x", evidence: [DEFECT_CODE] })).toContain("recorded by another run")

  // An issue-only claim (likely) and a claim with nothing checkable (speculative).
  expect(await call(hooks, "review_claim", ARCH, { assertion: "The issue asks for a cap at 500 and the change provides it", category: "scope", evidence: [{ kind: "issue", quote: "Cap page sizes at 500" }] })).toContain("confidence likely")
  expect(await call(hooks, "review_claim", ARCH, { assertion: "This might be slow on very large tables", category: "performance", evidence: [{ kind: "ref", locator: "intuition", observation: "large tables" }] })).toContain("confidence speculative")

  // Findings through the gate (warn mode: recorded, problems reported, not rejected).
  const guardOut = await runTool(hooks, "submit_review_findings", GUARD, { findings: [finding("HIGH", "Empty limit returns every row [claim:c1]")] })
  expect(guardOut).toContain("1 finding recorded")
  expect(guardOut).toContain("1 can block")
  const archOut = await runTool(hooks, "submit_review_findings", ARCH, {
    findings: JSON.stringify([
      finding("MEDIUM", "Magic number [claim:c2]", "src/limit.ts", 5),
      finding("HIGH", "Scope drift [claim:c3]", "src/limit.ts", 5),
      finding("MEDIUM", "Could be slow [claim:c4]", "src/page.ts", 6),
      finding("LOW", "Uncited nit", "src/limit.ts", 1),
    ]),
  })
  expect(archOut).toContain("4 findings recorded")
  expect(archOut).toContain("would be rejected in block mode")
  expect(archOut).toContain("HIGH is above what its claims support (likely → at most MEDIUM)")
  expect(archOut).toContain("cites no claim")

  // The architect refutes nothing it can't back: a refutation with failed counter-evidence doesn't land.
  expect(await call(hooks, "review_challenge_claim", ARCH, { id: "c1", new_status: "refuted", reason: "callers validate first", counter_evidence: [{ kind: "code", path: "src/page.ts", line: 3, quote: "if (raw === \"\") throw new Error()" }] })).toContain("stays open")

  // Status lists claims with corroboration columns.
  const status = await call(hooks, "review_status", PARENT, {})
  expect(status).toContain("| [claim:c1] | divisor-guard | verified | open | yes | yes |")

  // Consolidation: evidence verdict REQUEST CHANGES (verified HIGH with scenario on changed code).
  const consolidated = await runTool(hooks, "consolidate_dispatch", PARENT, {})
  expect(consolidated).toContain("Evidence verdict for")
  expect(consolidated).toContain("REQUEST CHANGES")
  expect(consolidated).toContain("1 blocking")
  expect(consolidated).toContain("Questions for the author")

  // Render: the JSON output is left intact; a note is appended after it.
  const renderOut = JSON.stringify({ findings: [{ id: "F1", severity: "HIGH", file: "src/limit.ts", line: 2, title: "Empty limit", change: "c", check: "k" }, { id: "F2", severity: "MEDIUM", file: "src/page.ts", line: 6, title: "Slow", change: "c", check: "k" }], body: "b", markers: [], resolved: [] })
  const rendered = await runTool(hooks, "render_review_findings", PARENT, {}, renderOut)
  expect(rendered.startsWith(renderOut)).toBe(true)
  expect(rendered).toContain("F1 HIGH: verified → blocking")
  expect(rendered).toContain("F2 MEDIUM: speculative → question")

  // Idle after consolidation closes: report + calibration.
  await hooks.event!({ event: { type: "session.idle", properties: { sessionID: PARENT } } as never })
  expect(repo.h.active(PARENT)).toBeNull()
  const closed = repo.h.db.review(review.id)!
  expect(closed.state).toBe("closed")
  const report = readFileSync(closed.reportPath!, "utf8")
  expect(report).toContain("Evidence verdict: **REQUEST CHANGES**")
  expect(report).toContain("### claim:c1")
  const cal = readFileSync(join(repo.state, "calibration.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  expect(cal.map((c) => c.agent).sort()).toEqual(["divisor-architect", "divisor-guard"])
  expect(cal.find((c) => c.agent === "divisor-guard")).toMatchObject({ claims: 1, verified: 1, findings: 1, blocking: 1 })
  expect(cal.find((c) => c.agent === "divisor-architect")).toMatchObject({ claims: 3, findings: 4, uncited: 1, overCap: 2 })
})

test("a verified refutation drops the claim from the verdict", async () => {
  repo = makeRepo()
  const h = repo.h
  h.open(PARENT, { kind: "pr", base_sha: repo.base, head_sha: repo.head }, "explicit")
  h.inherit(GUARD, PARENT, "divisor-guard @ m")
  h.inherit(ARCH, PARENT, "divisor-architect @ m")
  h.claim(GUARD, { assertion: "The new cap silently truncates large pages", scenario: SCENARIO, category: "correctness", evidence: [{ kind: "code", path: "src/limit.ts", line: 5, quote: "return Math.min(n, 500)" }] })
  h.checkFindings(GUARD, [finding("HIGH", "truncation [claim:c1]", "src/limit.ts", 5)])
  expect(h.verdictFor(h.active(PARENT)!).verdict).toBe("REQUEST CHANGES")
  const out = h.challenge(ARCH, { id: "c1", new_status: "refuted", reason: "the issue asks for exactly this cap", counter_evidence: [{ kind: "issue", quote: "Cap page sizes at 500" }] })
  // No issue text on this review: unchecked, so the refutation doesn't land.
  expect(out).toContain("stays open")
  const out2 = h.challenge(ARCH, { id: "c1", new_status: "refuted", reason: "AGENTS says bounded", counter_evidence: [RULE] })
  expect(out2).toContain("is now refuted")
  expect(h.verdictFor(h.active(PARENT)!).verdict).toBe("APPROVE")
  await rejects(() => h.claim(GUARD, { id: "c1", assertion: "reviving a refuted claim", category: "c", evidence: [DEFECT_CODE] }), /was refuted/)
})

test("block mode rejects a submission with problems, naming each", async () => {
  repo = makeRepo({ mode: "block" })
  const hooks = createHarness(repo.h)
  await runTool(hooks, "dispatch_review_runs", PARENT, dispatchArgs(repo))
  await created(hooks, GUARD, PARENT, "divisor-guard @ m")
  await rejects(
    () => runTool(hooks, "submit_review_findings", GUARD, { findings: [finding("HIGH", "no evidence at all")] }),
    /Findings not accepted[\s\S]*cites no claim/,
  )
  await call(hooks, "review_claim", GUARD, { assertion: "parseLimit returns 0 for an empty limit string", category: "correctness", evidence: [DEFECT_CODE] })
  await rejects(
    () => runTool(hooks, "submit_review_findings", GUARD, { findings: [finding("HIGH", "x [claim:c1]")] }),
    /HIGH needs a claim with a scenario/,
  )
  await rejects(
    () => runTool(hooks, "submit_review_findings", GUARD, { findings: [finding("MEDIUM", "x [claim:c1]", "src/page.ts", 6)] }),
    /names src\/page.ts, but its claims' verified evidence is in src\/limit.ts/,
  )
  expect(await runTool(hooks, "submit_review_findings", GUARD, { findings: [finding("MEDIUM", "x [claim:c1]")] })).toContain("1 finding recorded")
})

test("evidence is checked at the reviewed head, not the work tree", async () => {
  repo = makeRepo()
  repo.h.open(PARENT, { kind: "pr", base_sha: repo.base, head_sha: repo.head }, "explicit")
  // The session edits the file after the review opened; the claim must still be judged at head.
  repo.write("src/limit.ts", "// rewritten\n")
  expect(repo.h.claim(PARENT, { assertion: "parseLimit returns 0 for an empty limit string", category: "c", evidence: [DEFECT_CODE] })).toContain("confidence verified")
  expect(repo.h.claim(PARENT, { assertion: "the file is just a comment now", category: "c", evidence: [{ kind: "code", path: "src/limit.ts", line: 1, quote: "// rewritten and more" }] })).toContain("quote not found")
})

test("uncommitted local review checks the work tree", async () => {
  repo = makeRepo()
  repo.write("src/page.ts", readFileSync(join(repo.dir, "src/page.ts"), "utf8").replace("// a limit of 0 means no limit", "// a limit of zero now means the default page"))
  const r = repo.h.open(PARENT, { kind: "local", base_sha: repo.head, head_sha: repo.head, uncommitted: true }, "explicit")
  expect(r.diffFiles).toBe(1)
  expect(repo.h.claim(PARENT, { assertion: "the comment now contradicts the code", category: "docs", evidence: [{ kind: "code", path: "src/page.ts", line: 5, quote: "// a limit of zero now means the default page" }] })).toContain("in the diff")
})

test("open rejects unknown commits; paths outside the repo fail", async () => {
  repo = makeRepo()
  await rejects(() => repo.h.open(PARENT, { kind: "pr", base_sha: repo.base, head_sha: "deadbeefdeadbeef" }, "explicit"), /isn't in this repository/)
  repo.h.open(PARENT, { kind: "pr", base_sha: repo.base, head_sha: repo.head }, "explicit")
  expect(repo.h.claim(PARENT, { assertion: "reading outside the repository", category: "c", evidence: [{ kind: "code", path: "../../etc/passwd", line: 1, quote: "root:x:0:0:root" }] })).toContain("not a path inside the repository")
})

test("inert without a review: gated tools pass through untouched", async () => {
  repo = makeRepo()
  const hooks = createHarness(repo.h)
  expect(await runTool(hooks, "submit_review_findings", "ses_x", { findings: [finding("HIGH", "x")] })).toBe("ok")
  expect(await runTool(hooks, "consolidate_dispatch", "ses_x", {})).toBe("ok")
  expect(await runTool(hooks, "render_review_findings", "ses_x", {}, "{\"findings\":[]}")).toBe("{\"findings\":[]}")
  // Triage dispatch, or one without SHAs, doesn't open a review.
  expect(await runTool(hooks, "dispatch_review_runs", "ses_x", { ...dispatchArgs(repo), mode: "triage" })).toBe("ok")
  expect(await runTool(hooks, "dispatch_review_runs", "ses_x", { mode: "code", session_metadata: { input_context: { kind: "issue", issue_number: 1 } } })).toBe("ok")
  expect(await call(hooks, "review_status", "ses_x", {})).toContain("No review is open")
  // A dispatch naming a commit that isn't fetched still runs; it just isn't harnessed.
  const unfetched = { ...dispatchArgs(repo), session_metadata: { input_context: { kind: "pr", pr_number: 1, base_ref: "main", base_sha: repo.base, head_ref: "f", head_sha: "0123456789abcdef" } } }
  expect(await runTool(hooks, "dispatch_review_runs", "ses_x", unfetched)).toContain("No review opened")
  expect(repo.h.active("ses_x")).toBeNull()
  const msgs = [{ info: { sessionID: "ses_x" }, parts: [] }]
  await hooks["experimental.chat.messages.transform"]!({} as never, { messages: msgs } as never)
  expect(msgs).toHaveLength(1)
})

test("supervisor side sessions are ignored", async () => {
  repo = makeRepo()
  const hooks = createHarness(repo.h)
  await runTool(hooks, "dispatch_review_runs", PARENT, dispatchArgs(repo))
  await created(hooks, "ses_audit", PARENT, "supervisor-audit @ x")
  expect(repo.h.db.binding("ses_audit")).toBeNull()
})

test("tool args are validated", async () => {
  repo = makeRepo()
  const hooks = createHarness(repo.h)
  await call(hooks, "review_open", PARENT, { kind: "pr", base_sha: repo.base, head_sha: repo.head })
  expect(await call(hooks, "review_claim", PARENT, { assertion: "short", category: "c", evidence: [] })).toContain("[review-harness]")
})

test("plugin server: loads once per directory, registers the skill", async () => {
  repo = makeRepo()
  const options = { stateDir: repo.state }
  const input = { directory: repo.dir, worktree: repo.dir, client: undefined } as never
  const first = await server(input, options)
  expect(Object.keys(first.tool ?? {}).sort()).toEqual(["review_challenge_claim", "review_claim", "review_close", "review_open", "review_status"])
  const cfg: { skills?: { paths?: string[] } } = {}
  await first.config!(cfg as never)
  expect(cfg.skills!.paths!.some((p) => existsSync(join(p, "review-evidence/SKILL.md")))).toBe(true)
  // A second copy of the plugin (another module URL) for the same directory is skipped.
  const { registerLoad } = await import("../src/shared-state")
  expect(registerLoad(repo.dir, "file:///other/copy/index.ts").length).toBe(1)
  await first.dispose!()
})

test("config file in the work tree is read", async () => {
  repo = makeRepo()
  const { loadConfig } = await import("../src/config")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(join(repo.dir, ".opencode"), { recursive: true })
  writeFileSync(join(repo.dir, ".opencode/review-harness.json"), JSON.stringify({ quoteSlack: 1, severityCaps: { likely: "LOW" } }))
  const cfg = loadConfig(repo.dir, { mode: "block" })
  expect(cfg).toMatchObject({ quoteSlack: 1, mode: "block", severityCaps: { verified: "CRITICAL", likely: "LOW", speculative: "LOW" } })
})
