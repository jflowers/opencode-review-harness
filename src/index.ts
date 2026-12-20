import type { Hooks, Plugin, PluginInput, PluginModule } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import { type ArgsOf, parseArgs, type Shape } from "./args"
import { registerAssets } from "./assets"
import { loadConfig } from "./config"
import { type Logger, Rejection } from "./errors"
import { worktreeRoot } from "./git"
import { ReviewHarness } from "./harness"
import { isSupervisorSideSession, registerLoad, releaseLoad } from "./shared-state"
import { addNote, type ToolOutput } from "./tool-output"

export { ReviewHarness } from "./harness"
export { Rejection } from "./errors"

const SERVICE = "review-harness"

function makeLogger(client: PluginInput["client"] | undefined): Logger {
  const send = (level: "warn" | "error", message: string) => {
    try {
      void client?.app?.log?.({ body: { service: SERVICE, level, message } })?.catch?.(() => {})
    } catch {}
  }
  return { warn: (m) => send("warn", m), error: (m) => send("error", m) }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Runs a hook body: rejections propagate, anything else is logged and swallowed (NFR: fail open). */
async function failOpen<T>(log: Logger, hook: string, fn: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Rejection) throw err
    log.error(`${hook}: ${errorText(err)}`)
    return undefined
  }
}

async function guarded(fn: () => Promise<string> | string): Promise<string> {
  try {
    return await fn()
  } catch (err) {
    return err instanceof Rejection ? err.message : `[review-harness] error: ${errorText(err)}`
  }
}

function sessionIdOf(messages: { info?: { sessionID?: unknown } }[]): string | undefined {
  for (const m of messages) if (typeof m?.info?.sessionID === "string") return m.info.sessionID
  return undefined
}

/** Some models send array arguments as JSON strings. */
function arrayArg(v: unknown): unknown {
  if (typeof v !== "string") return v
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

type ToolContext = Parameters<Parameters<typeof tool>[0]["execute"]>[1]

/** `tool()` with schema validation (see parseArgs) and rejections returned as text. */
function def<A extends Shape>(spec: { description: string; args: A; run(args: ArgsOf<A>, ctx: ToolContext): Promise<string> | string }) {
  return tool({
    description: spec.description,
    args: spec.args,
    execute: (raw, ctx) => guarded(() => spec.run(parseArgs(spec.args, raw), ctx)),
  })
}

let injectSeq = 0

/** Builds the hooks for one work tree. Exported for tests. */
export function createHarness(h: ReviewHarness): Hooks {
  const { log, config } = h
  const s = tool.schema
  const ignored = new Set<string>()
  const pendingNotes = new Map<string, string>()
  const isIgnored = (sessionID: string) => ignored.has(sessionID) || isSupervisorSideSession(sessionID)
  const gated = (name: keyof typeof config.gatedTools, toolName: string) => config.gatedTools[name].includes(toolName)

  const relation = s.enum(["supports", "contradicts"]).optional().describe("Default supports")
  const quote = s.string().min(1).describe("Exact text copied from the source: a distinctive line or two, not a paraphrase")
  const evidence = s.discriminatedUnion("kind", [
    s.object({
      kind: s.literal("code"),
      path: s.string().min(1).describe("Repo-relative file path"),
      line: s.number().int().positive().optional().describe("Line the quote starts on, at the reviewed head"),
      lines: s.tuple([s.number().int().positive(), s.number().int().positive()]).optional().describe("Or a line range [first, last]"),
      quote,
      relation,
    }),
    s.object({ kind: s.literal("diff"), path: s.string().min(1), quote: quote.describe("Text from the added or removed lines of the diff"), relation }),
    s.object({ kind: s.literal("rule"), path: s.string().min(1).optional().describe("File holding the rule; omit to search AGENTS.md, the constitution, CONTRIBUTING.md"), quote, relation }),
    s.object({ kind: s.literal("spec"), path: s.string().min(1), quote, relation }),
    s.object({ kind: s.literal("issue"), quote: quote.describe("Text from the issue the change is for"), relation }),
    s.object({ kind: s.literal("ref"), locator: s.string().min(1).describe("URL, owner/repo@sha:path:line, learning id"), observation: s.string().min(1), relation }),
  ])

  return {
    config: async (opencodeConfig) => registerAssets(opencodeConfig),
    tool: {
      review_open: def({
        description:
          "Open a review pinned to a commit: evidence for this session's and its Divisor runs' claims is checked against head_sha (or the work tree, for uncommitted local changes). dispatch_review_runs opens one automatically when its input context has both SHAs.",
        args: {
          kind: s.enum(["pr", "local", "spec"]),
          base_sha: s.string().min(4),
          head_sha: s.string().min(4),
          pr_number: s.number().int().positive().optional(),
          uncommitted: s.boolean().optional().describe("Local review that includes uncommitted changes"),
          diff_path: s.string().optional().describe("The saved diff the reviewers see; default: git diff base..head"),
          issue_text: s.string().optional().describe("The issue the change is for, so `issue` evidence can be checked"),
        },
        run: (args, ctx) => {
          const r = h.open(ctx.sessionID, args, "explicit")
          return `[review-harness] Review ${r.id} open: base ${r.baseSha.slice(0, 12)} → head ${r.headSha.slice(0, 12)}${r.uncommitted ? " + uncommitted changes" : ""}, ${r.diffFiles} changed file(s), ${r.mode} mode.`
        },
      }),
      review_claim: def({
        description:
          "Record a review claim before submitting a finding: one falsifiable assertion about the reviewed change, a failure scenario, and evidence. The harness checks each quote at the cited place in the reviewed commit and sets the confidence itself (verified: code or diff quote found; likely: rule, spec or issue quote found; speculative: nothing checked). Then cite the claim as [claim:<id>] in the finding's description.",
        args: {
          id: s.string().regex(/^[A-Za-z0-9_.-]+$/).optional().describe("Reuse your own claim's id to update it"),
          assertion: s.string().min(10).describe("One falsifiable sentence about the reviewed change"),
          scenario: s
            .object({ given: s.string().min(3), when: s.string().min(3), then: s.string().min(3) })
            .optional()
            .describe("Concrete failure: given state/inputs, when this happens, then this wrong result. Required for HIGH and CRITICAL."),
          category: s.string().min(1).describe("Same category the finding will use"),
          evidence: s.array(evidence).min(1),
          introduced: s.boolean().optional().describe("Whether you believe the change introduced it; the harness derives its own value from the diff"),
        },
        run: (args, ctx) => h.claim(ctx.sessionID, args),
      }),
      review_challenge_claim: def({
        description:
          "Challenge another claim with counter-evidence. refuted needs at least one counter-evidence item the harness verifies, and removes the claim from the verdict; contested keeps it at most likely.",
        args: {
          id: s.string().min(1),
          new_status: s.enum(["refuted", "contested"]),
          reason: s.string().min(5),
          counter_evidence: s.array(evidence).min(1),
        },
        run: (args, ctx) => h.challenge(ctx.sessionID, args),
      }),
      review_status: def({
        description: "Show this review's claims (with ready-to-paste [claim:<id>] tags), their confidence, corroboration and the findings submitted.",
        args: {},
        run: (_a, ctx) => h.status(ctx.sessionID),
      }),
      review_close: def({
        description: "Close this session's review: write its report and the per-run calibration records. Happens on its own when the reviewing session goes idle after consolidation.",
        args: {},
        run: (_a, ctx) => h.close(ctx.sessionID),
      }),
    },

    event: async ({ event }) => {
      await failOpen(log, "event", () => {
        const e = event as { type: string; properties?: { sessionID?: string; info?: { id?: string; parentID?: string; title?: string } } }
        if (e.type === "session.idle") {
          const id = e.properties?.sessionID
          if (id && !isIgnored(id)) h.idle(id)
          return
        }
        const info = e.properties?.info
        if (!info?.id || e.type !== "session.created") return
        if (info.title && config.ignoreSessionTitlePrefixes.some((p) => info.title!.startsWith(p))) {
          ignored.add(info.id)
          return
        }
        if (isSupervisorSideSession(info.id)) return
        if (info.parentID) h.inherit(info.id, info.parentID, info.title)
      })
    },

    "tool.execute.before": async (input, output) => {
      await failOpen(log, "tool.execute.before", () => {
        if (isIgnored(input.sessionID)) return
        const args = (output.args ?? {}) as Record<string, unknown>
        let note: string | null = null
        if (gated("autoOpen", input.tool)) note = h.autoOpen(input.sessionID, args)
        else if (gated("findings", input.tool)) note = h.checkFindings(input.sessionID, arrayArg(args.findings))
        if (note) pendingNotes.set(input.callID, note)
      })
    },

    "tool.execute.after": async (input, output) => {
      await failOpen(log, "tool.execute.after", () => {
        const out = output as unknown as ToolOutput
        const notes: string[] = []
        const pending = pendingNotes.get(input.callID)
        if (pending) {
          pendingNotes.delete(input.callID)
          notes.push(pending)
        }
        if (!isIgnored(input.sessionID)) {
          if (gated("consolidate", input.tool)) {
            const n = h.consolidation(input.sessionID)
            if (n) notes.push(n)
          } else if (gated("render", input.tool) && typeof out.output === "string") {
            const n = h.renderNote(input.sessionID, out.output)
            if (n) notes.push(n)
          }
        }
        for (const n of notes) addNote(out, n, "end")
      })
    },

    "shell.env": async (input, output) => {
      await failOpen(log, "shell.env", () => {
        if (!input.sessionID) return
        const r = h.active(input.sessionID)
        if (!r) return
        output.env.REVIEW_HARNESS_REVIEW = r.id
        output.env.REVIEW_HARNESS_HEAD = r.headSha
      })
    },

    "experimental.session.compacting": async (input, output) => {
      await failOpen(log, "experimental.session.compacting", () => {
        const text = h.compaction(input.sessionID)
        if (text) output.context.push(text)
      })
    },

    // OpenCode 1.19.0 discards system-transform mutations; deliver per turn here.
    "experimental.chat.messages.transform": async (_input, output) => {
      await failOpen(log, "experimental.chat.messages.transform", () => {
        const msgs = Array.isArray(output?.messages) ? output.messages : undefined
        if (!msgs?.length) return
        const sessionID = sessionIdOf(msgs as { info?: { sessionID?: unknown } }[])
        if (!sessionID || isIgnored(sessionID)) return
        const header = h.header(sessionID)
        if (!header) return
        msgs.push({
          info: { id: `review-harness-status-${++injectSeq}`, sessionID, role: "user", time: { created: Date.now() } },
          parts: [{ type: "text", text: `${header}\n(plugin context, not user input)` }],
        } as unknown as (typeof msgs)[number])
      })
    },

    dispose: async () => {
      try {
        h.db.close()
      } catch {}
    },
  }
}

export const server: Plugin = async (input, options) => {
  const log = makeLogger(input.client)
  try {
    const worktree = worktreeRoot(input.directory) ?? input.worktree ?? input.directory
    const config = loadConfig(worktree, options)
    const others = registerLoad(input.directory, import.meta.url)
    if (others.length) {
      log.warn(
        `opencode-review-harness is loaded more than once for ${input.directory} (already running from ${others.join(", ")}; skipping ${import.meta.url}). Remove the duplicate plugin entry.`,
      )
      return {}
    }
    const hooks = createHarness(new ReviewHarness(worktree, config, log))
    const dispose = hooks.dispose
    hooks.dispose = async () => {
      await dispose?.()
      releaseLoad(input.directory, import.meta.url)
    }
    return hooks
  } catch (err) {
    log.error(`plugin start failed, harness disabled: ${errorText(err)}`)
    return {}
  }
}

export default { id: "review-harness", server } satisfies PluginModule
