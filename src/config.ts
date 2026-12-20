import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW"
export type Confidence = "verified" | "likely" | "speculative"

/** SPEC §3.2. */
export interface ReviewConfig {
  /** Root for the DB, stored diffs and reports. */
  stateDir: string
  /** warn: gates record and annotate, never throw. block: gates throw. */
  mode: "warn" | "block"
  /** Lines either side of a cited line that a quote may start in. */
  quoteSlack: number
  /** Quotes shorter than this (normalized) are too easy to match by accident: unchecked. */
  minQuoteChars: number
  /** Files larger than this aren't read for quote checks. */
  maxFileBytes: number
  /** Files `rule` evidence may cite without a path being in the diff. */
  ruleSources: string[]
  severityCaps: Record<Confidence, Severity>
  /** Findings at or above this severity need a claim with a scenario. */
  scenarioRequiredFrom: Severity
  gatedTools: {
    findings: string[]
    consolidate: string[]
    render: string[]
    autoOpen: string[]
  }
  /** Calibration records (FR-R3) go here, relative to stateDir unless absolute. */
  calibrationFile: string
  ignoreSessionTitlePrefixes: string[]
}

export const DEFAULTS: ReviewConfig = {
  stateDir: "~/.local/share/opencode-review-harness",
  mode: "warn",
  quoteSlack: 3,
  minQuoteChars: 12,
  maxFileBytes: 2 * 1024 * 1024,
  ruleSources: ["AGENTS.md", ".specify/memory/constitution.md", "CONTRIBUTING.md"],
  severityCaps: { verified: "CRITICAL", likely: "MEDIUM", speculative: "LOW" },
  scenarioRequiredFrom: "HIGH",
  gatedTools: {
    findings: ["submit_review_findings"],
    consolidate: ["consolidate_dispatch", "finalize_review_dispatch"],
    render: ["render_review_findings"],
    autoOpen: ["dispatch_review_runs"],
  },
  calibrationFile: "calibration.jsonl",
  ignoreSessionTitlePrefixes: ["supervisor-audit @", "supervisor-repair @"],
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p
}

function merge(base: ReviewConfig, over: Partial<ReviewConfig> | undefined): ReviewConfig {
  if (!over || typeof over !== "object") return base
  return {
    ...base,
    ...over,
    severityCaps: { ...base.severityCaps, ...(over.severityCaps ?? {}) },
    gatedTools: { ...base.gatedTools, ...(over.gatedTools ?? {}) },
  }
}

/** Plugin options over `<worktree>/.opencode/review-harness.json` over defaults. */
export function loadConfig(worktree: string, options?: unknown): ReviewConfig {
  let fileCfg: Partial<ReviewConfig> | undefined
  const file = join(worktree, ".opencode/review-harness.json")
  if (existsSync(file)) {
    try {
      fileCfg = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      fileCfg = undefined
    }
  }
  const cfg = merge(merge(DEFAULTS, fileCfg), options as Partial<ReviewConfig> | undefined)
  return { ...cfg, stateDir: expandHome(cfg.stateDir) }
}
