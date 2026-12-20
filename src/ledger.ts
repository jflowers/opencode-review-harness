/**
 * The ledger's rules, as pure functions (SPEC FR-C4, FR-F2, FR-F3, FR-G1).
 * Nothing here touches the DB or git, so every rule is unit-tested directly.
 */
import type { Confidence, ReviewConfig, Severity } from "./config"
import type { CheckedEvidence } from "./verify"

export const SEVERITIES: Severity[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"]
export const CONFIDENCES: Confidence[] = ["speculative", "likely", "verified"]

export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s)
}

export function confidenceRank(c: Confidence): number {
  return CONFIDENCES.indexOf(c)
}

function minConfidence(a: Confidence, b: Confidence): Confidence {
  return confidenceRank(a) <= confidenceRank(b) ? a : b
}

const STRONG = new Set(["code", "diff", "run", "tool"])
const MEDIUM = new Set(["rule", "spec", "issue"])

/**
 * FR-C4: confidence from supporting evidence the harness verified. A verified
 * contradicting item caps the claim at `likely`.
 */
export function deriveConfidence(evidence: CheckedEvidence[]): Confidence {
  const verified = evidence.filter((e) => e.check.status === "verified")
  const supports = verified.filter((e) => e.relation === "supports")
  let c: Confidence = "speculative"
  if (supports.some((e) => STRONG.has(e.kind))) c = "verified"
  else if (supports.some((e) => MEDIUM.has(e.kind))) c = "likely"
  if (verified.some((e) => e.relation === "contradicts")) c = minConfidence(c, "likely")
  return c
}

/** FR-C5: whether the cited code is part of the change, from verified code/diff evidence. */
export function deriveIntroduced(evidence: CheckedEvidence[]): boolean | null {
  const located = evidence.filter((e) => e.relation === "supports" && e.check.status === "verified" && e.check.introduced !== undefined)
  if (!located.length) return null
  return located.some((e) => e.check.introduced === true)
}

export type ClaimStatus = "open" | "contested" | "refuted"

/** A claim's confidence as it counts after challenges: contested caps at likely; refuted counts for nothing. */
export function effectiveConfidence(confidence: Confidence, status: ClaimStatus): Confidence | null {
  if (status === "refuted") return null
  return status === "contested" ? minConfidence(confidence, "likely") : confidence
}

/** `[claim:<id>]` tags outside fenced code blocks, in order, without duplicates. */
export function claimTags(text: string): string[] {
  const unfenced = text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ")
  const ids: string[] = []
  for (const m of unfenced.matchAll(/\[claim:\s*([A-Za-z0-9_.-]+)\s*\]/g)) if (!ids.includes(m[1]!)) ids.push(m[1]!)
  return ids
}

/** FR-F3: the most severe finding a claim of this confidence can back. */
export function severityCap(c: Confidence | null, cfg: ReviewConfig): Severity {
  return c === null ? "LOW" : cfg.severityCaps[c]
}

export interface CitedClaim {
  id: string
  confidence: Confidence
  status: ClaimStatus
  hasScenario: boolean
  introduced: boolean | null
}

export interface FindingAssessment {
  /** Strongest effective confidence among the cited, non-refuted claims; null when none. */
  strongest: Confidence | null
  cap: Severity
  overCap: boolean
  /** Severity needs a scenario and no cited claim at the strongest confidence has one. */
  missingScenario: boolean
  /** What the finding counts as in the evidence verdict (FR-G1, FR-G3). */
  kind: "blocking" | "advisory" | "question"
  missing: string[]
  refuted: string[]
}

/** Assesses one submitted finding against the claims it cites. */
export function assessFinding(severity: Severity, cited: string[], claims: Map<string, CitedClaim>, cfg: ReviewConfig): FindingAssessment {
  const missing = cited.filter((id) => !claims.has(id))
  const refuted = cited.filter((id) => claims.get(id)?.status === "refuted")
  const live = cited.map((id) => claims.get(id)).filter((c): c is CitedClaim => !!c && c.status !== "refuted")
  let strongest: Confidence | null = null
  for (const c of live) {
    const e = effectiveConfidence(c.confidence, c.status)
    if (e && (strongest === null || confidenceRank(e) > confidenceRank(strongest))) strongest = e
  }
  const cap = severityCap(strongest, cfg)
  const overCap = severityRank(severity) > severityRank(cap)
  const atStrongest = live.filter((c) => effectiveConfidence(c.confidence, c.status) === strongest)
  const needsScenario = severityRank(severity) >= severityRank(cfg.scenarioRequiredFrom)
  const missingScenario = needsScenario && !atStrongest.some((c) => c.hasScenario)
  const effective = overCap ? cap : severity
  let kind: FindingAssessment["kind"] = "question"
  if (strongest === "verified" || strongest === "likely") kind = "advisory"
  // D8: pre-existing code backs advisories only.
  const blockingClaim = atStrongest.some((c) => c.hasScenario && c.introduced !== false)
  if (strongest === "verified" && severityRank(effective) >= severityRank("HIGH") && !missingScenario && blockingClaim) kind = "blocking"
  return { strongest, cap, overCap, missingScenario, kind, missing, refuted }
}

export type Verdict = "APPROVE" | "APPROVE WITH ADVISORIES" | "REQUEST CHANGES"

/** FR-G1: the verdict the ledger supports. */
export function evidenceVerdict(kinds: FindingAssessment["kind"][]): Verdict {
  if (kinds.includes("blocking")) return "REQUEST CHANGES"
  if (kinds.includes("advisory")) return "APPROVE WITH ADVISORIES"
  return "APPROVE"
}

/** FR-C7: two claims' verified code evidence overlaps (same path, overlapping start lines within slack). */
export function codeOverlaps(a: CheckedEvidence[], b: CheckedEvidence[], slack: number): boolean {
  const spots = (ev: CheckedEvidence[]) =>
    ev.flatMap((e) => (e.kind === "code" && e.check.status === "verified" ? (e.check.foundAt ?? []).map((l) => ({ path: e.path, l })) : []))
  const sa = spots(a)
  const sb = spots(b)
  return sa.some((x) => sb.some((y) => x.path === y.path && Math.abs(x.l - y.l) <= slack))
}
