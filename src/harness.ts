import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, isAbsolute, join, resolve } from "node:path"
import type { ReviewConfig, Severity } from "./config"
import { type Claim, type FindingRecord, type Review, ReviewDb, type Scenario, type SubmittedFinding, now } from "./db"
import { type DiffIndex, parseDiff } from "./diff"
import { Rejection, type Logger } from "./errors"
import { diffText, readAtCommit, readInWorktree, repoPath, resolveCommit } from "./git"
import {
  type CitedClaim,
  type FindingAssessment,
  type Verdict,
  assessFinding,
  claimTags,
  codeOverlaps,
  deriveConfidence,
  deriveIntroduced,
  effectiveConfidence,
  evidenceVerdict,
  SEVERITIES,
} from "./ledger"
import { renderReport } from "./report"
import { type CheckedEvidence, type Evidence, type ReviewSource, checkEvidence } from "./verify"

export interface OpenArgs {
  kind: "pr" | "local" | "spec"
  base_sha: string
  head_sha: string
  pr_number?: number
  uncommitted?: boolean
  diff_path?: string
  issue_text?: string
}

export interface ClaimArgs {
  id?: string
  assertion: string
  scenario?: Scenario
  category: string
  evidence: Evidence[]
  introduced?: boolean
}

export interface ChallengeArgs {
  id: string
  new_status: "refuted" | "contested"
  reason: string
  counter_evidence: Evidence[]
}

const SEV = new Set<string>(SEVERITIES)

function isFinding(v: unknown): v is SubmittedFinding {
  const f = v as Partial<SubmittedFinding> | null
  return !!f && typeof f === "object" && typeof f.severity === "string" && SEV.has(f.severity) && typeof f.description === "string"
}

/** "<agent> @ <model> (variant)" is how review-dispatch titles a Divisor run (lib/agent-executor.ts). */
export function parseRunTitle(title: string | undefined): { agent: string | null; model: string | null } {
  const m = title ? /^(\S+) @ (\S+)/.exec(title) : null
  return m ? { agent: m[1]!, model: m[2]! } : { agent: null, model: null }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`
}

export class ReviewHarness {
  readonly db: ReviewDb
  private readonly sources = new Map<string, ReviewSource>()

  constructor(
    readonly worktree: string,
    readonly config: ReviewConfig,
    readonly log: Logger,
    db?: ReviewDb,
  ) {
    this.db = db ?? new ReviewDb(join(config.stateDir, "review.sqlite"))
  }

  // ── reviews and sessions ───────────────────────────────────

  /** The open (or consolidated) review this session is bound to. */
  active(sessionId: string): Review | null {
    const b = this.db.binding(sessionId)
    if (!b) return null
    const r = this.db.review(b.reviewId)
    return r && r.state !== "closed" ? r : null
  }

  private require(sessionId: string): Review {
    const r = this.active(sessionId)
    if (!r) throw new Rejection("No review is open for this session. The reviewing command opens one (review_open, or automatically on dispatch_review_runs).")
    return r
  }

  private newId(r: { kind: string; prNumber: number | null; headSha: string }): string {
    const day = now().slice(0, 10).replace(/-/g, "")
    const repo = basename(this.worktree).replace(/[^A-Za-z0-9_.@-]/g, "-")
    const base = `${day}-${repo}-${r.prNumber !== null ? `pr${r.prNumber}` : r.headSha.slice(0, 8)}`
    let id = base
    for (let n = 2; this.db.idExists(id); n++) id = `${base}-${n}`
    return id
  }

  open(sessionId: string, args: OpenArgs, openedBy: "explicit" | "auto"): Review {
    const base = resolveCommit(this.worktree, args.base_sha)
    const head = resolveCommit(this.worktree, args.head_sha)
    for (const [name, given, sha] of [["base", args.base_sha, base], ["head", args.head_sha, head]] as const) {
      if (!sha) throw new Rejection(`The ${name} commit ${given} isn't in this repository. Fetch it first: git fetch origin ${given}`)
    }
    const current = this.active(sessionId)
    if (current && current.headSha === head && current.baseSha === base && current.uncommitted === !!args.uncommitted) return current

    const prNumber = args.pr_number ?? null
    const id = this.newId({ kind: args.kind, prNumber, headSha: head! })
    const dir = join(this.config.stateDir, "reviews", id)
    mkdirSync(dir, { recursive: true })
    const diffFile = join(dir, "diff.patch")
    const given = args.diff_path ? (isAbsolute(args.diff_path) ? args.diff_path : resolve(this.worktree, args.diff_path)) : null
    if (given && existsSync(given)) copyFileSync(given, diffFile)
    else writeFileSync(diffFile, diffText(this.worktree, base!, head!, !!args.uncommitted))
    const hasIssue = typeof args.issue_text === "string" && args.issue_text.trim() !== ""
    if (hasIssue) writeFileSync(join(dir, "issue.md"), args.issue_text!)

    const review: Review = {
      id,
      worktree: this.worktree,
      kind: args.kind,
      baseSha: base!,
      headSha: head!,
      uncommitted: !!args.uncommitted,
      prNumber,
      mode: this.config.mode,
      state: "open",
      ownerSession: sessionId,
      openedBy,
      dir,
      hasIssue,
      diffFiles: 0,
      evidenceVerdict: null,
      reportPath: null,
      calibrationWritten: false,
      createdAt: now(),
      updatedAt: now(),
    }
    review.diffFiles = this.source(review).diff.size
    this.db.insertReview(review)
    this.db.bind({ sessionId, reviewId: id, agent: null, model: null })
    this.db.event(id, sessionId, "open", { openedBy, base: review.baseSha, head: review.headSha, uncommitted: review.uncommitted })
    return review
  }

  /**
   * FR-O4: open a review from dispatch_review_runs' arguments, when they
   * carry a PR or local input context with both SHAs. Returns a note, or null.
   */
  autoOpen(sessionId: string, args: Record<string, unknown>): string | null {
    const mode = args.mode
    if (mode !== "code" && mode !== "specs") return null
    const meta = args.session_metadata as { input_context?: Record<string, unknown> } | undefined
    const ic = meta?.input_context
    if (!ic || (ic.kind !== "pr" && ic.kind !== "local")) return null
    if (typeof ic.base_sha !== "string" || typeof ic.head_sha !== "string") return null
    const before = this.active(sessionId)
    let review: Review
    try {
      review = this.open(
        sessionId,
        {
          kind: mode === "specs" ? "spec" : (ic.kind as "pr" | "local"),
          base_sha: ic.base_sha,
          head_sha: ic.head_sha,
          pr_number: typeof ic.pr_number === "number" ? ic.pr_number : undefined,
          uncommitted: ic.uncommitted === true,
          diff_path: typeof args.diff_path === "string" ? args.diff_path : undefined,
          issue_text: typeof args.issue_content === "string" ? args.issue_content : undefined,
        },
        "auto",
      )
    } catch (err) {
      // Never block the dispatch itself: say why the review isn't harnessed.
      const why = err instanceof Error ? err.message : String(err)
      this.log.warn(`auto-open failed: ${why}`)
      return `[review-harness] No review opened, so this dispatch isn't checked: ${why}`
    }
    if (before?.id === review.id) return null
    return `[review-harness] Review ${review.id} opened for ${review.headSha.slice(0, 12)} (${review.mode} mode). Divisor runs from this dispatch record claims with review_claim and cite them as [claim:<id>] in their findings.`
  }

  /** FR-O3: a child session (a Divisor run) inherits its parent's review. */
  inherit(childId: string, parentId: string, title?: string): void {
    const parent = this.db.binding(parentId)
    if (!parent) return
    const r = this.db.review(parent.reviewId)
    if (!r || r.state === "closed") return
    const { agent, model } = parseRunTitle(title)
    this.db.bind({ sessionId: childId, reviewId: r.id, agent, model })
    this.db.event(r.id, childId, "inherit", { parent: parentId, agent, model })
  }

  /** The pinned material evidence is checked against (SPEC §3.4; uncommitted: §3.13). */
  source(r: Review): ReviewSource {
    const cached = this.sources.get(r.id)
    if (cached) return cached
    const diffFile = join(r.dir, "diff.patch")
    const diff: DiffIndex = existsSync(diffFile) ? parseDiff(readFileSync(diffFile, "utf8")) : new Map()
    const issueFile = join(r.dir, "issue.md")
    const max = this.config.maxFileBytes
    const src: ReviewSource = {
      read: (p) => (r.uncommitted ? readInWorktree(r.worktree, p, max) : readAtCommit(r.worktree, r.headSha, p, max)),
      path: (p) => repoPath(r.worktree, p),
      diff,
      issue: r.hasIssue && existsSync(issueFile) ? readFileSync(issueFile, "utf8") : null,
      ruleSources: this.config.ruleSources,
    }
    this.sources.set(r.id, src)
    return src
  }

  private check(r: Review, evidence: Evidence[]): CheckedEvidence[] {
    const src = this.source(r)
    return evidence.map((e) => {
      const withPath = "path" in e && typeof e.path === "string" ? { ...e, path: src.path(e.path) ?? e.path } : e
      return checkEvidence(withPath as Evidence, src, this.config)
    })
  }

  // ── claims ─────────────────────────────────────────────────

  private nextClaimId(reviewId: string): string {
    const ids = new Set(this.db.claims(reviewId).map((c) => c.id))
    let n = ids.size + 1
    while (ids.has(`c${n}`)) n++
    return `c${n}`
  }

  claim(sessionId: string, args: ClaimArgs): string {
    const r = this.require(sessionId)
    const binding = this.db.binding(sessionId)
    const existing = args.id ? this.db.claim(r.id, args.id) : null
    if (existing && existing.sessionId !== sessionId) {
      throw new Rejection(`Claim ${existing.id} was recorded by another run. Record your own claim, or challenge it with review_challenge_claim.`)
    }
    if (existing?.status === "refuted") throw new Rejection(`Claim ${existing.id} was refuted. Record a new claim instead of reviving it.`)
    if (!args.evidence.length) throw new Rejection("A claim needs at least one evidence item.")

    const evidence = this.check(r, args.evidence)
    const confidence = deriveConfidence(evidence)
    const introduced = deriveIntroduced(evidence)
    const id = existing?.id ?? (args.id && !this.db.claim(r.id, args.id) ? args.id : this.nextClaimId(r.id))
    const at = now()
    const claim: Claim = {
      id,
      sessionId,
      agent: binding?.agent ?? null,
      assertion: args.assertion,
      scenario: args.scenario ?? null,
      category: args.category,
      evidence,
      confidence,
      status: existing?.status ?? "open",
      introduced,
      introducedClaimed: args.introduced !== undefined && introduced !== null && args.introduced !== introduced ? args.introduced : null,
      history: [...(existing?.history ?? []), { at, sessionId, kind: existing ? "updated" : "recorded", detail: `${confidence}` }],
      challenges: existing?.challenges ?? [],
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    }
    this.db.putClaim(r.id, claim)
    this.db.event(r.id, sessionId, "claim", { id, confidence, checks: evidence.map((e) => e.check.status) })
    return this.claimReport(claim)
  }

  private claimReport(c: Claim): string {
    const lines = [`[claim:${c.id}] recorded: confidence ${c.confidence}${c.status !== "open" ? ` (${c.status})` : ""}.`]
    c.evidence.forEach((e, i) => {
      const where = "path" in e && e.path ? ` ${e.path}${e.kind === "code" ? `:${e.lines ? e.lines.join("-") : e.line}` : ""}` : ""
      const extra = e.check.introduced === undefined ? "" : e.check.introduced ? ", in the diff" : ", pre-existing"
      lines.push(`  ${i + 1}. ${e.kind}${where} (${e.relation}): ${e.check.status}${e.check.reason ? ` — ${e.check.reason}` : ""}${extra}`)
    })
    if (c.introducedClaimed !== null) lines.push(`  Note: you said introduced=${c.introducedClaimed}; the cited lines say ${c.introduced}. The harness uses its own value.`)
    if (c.confidence === "speculative") {
      lines.push("  Nothing was verified, so a finding citing only this claim will be a LOW question for the author. Fix the failed locators above, or quote the code exactly.")
    } else if (c.confidence === "likely") {
      lines.push(`  Backed by a rule, spec or issue only: findings citing it are capped at ${this.config.severityCaps.likely}. Add a code or diff quote to go higher.`)
    }
    if (!c.scenario) lines.push(`  No scenario: findings at ${this.config.scenarioRequiredFrom} or above need one (given / when / then).`)
    lines.push(`  Cite it in the finding's description as [claim:${c.id}].`)
    return lines.join("\n")
  }

  challenge(sessionId: string, args: ChallengeArgs): string {
    const r = this.require(sessionId)
    const c = this.db.claim(r.id, args.id)
    if (!c) throw new Rejection(`No claim ${args.id} in review ${r.id}. review_status lists the claims.`)
    if (c.status === "refuted") return `[claim:${c.id}] is already refuted.`
    if (!args.counter_evidence.length) throw new Rejection("A challenge needs at least one counter-evidence item.")
    const counter = this.check(r, args.counter_evidence.map((e) => ({ ...e, relation: "supports" as const })))
    const verified = counter.some((e) => e.check.status === "verified")
    const accepted = args.new_status === "contested" || verified
    c.challenges.push({ at: now(), sessionId, newStatus: args.new_status, counter, accepted })
    const lines: string[] = []
    if (accepted) {
      c.status = args.new_status
      c.history.push({ at: now(), sessionId, kind: "challenged", detail: `${args.new_status}: ${args.reason}` })
      lines.push(`[claim:${c.id}] is now ${c.status}.${c.status === "contested" ? " It counts as at most likely." : " It no longer backs any finding."}`)
    } else {
      lines.push(`[claim:${c.id}] stays ${c.status}: refuting needs at least one verified counter-evidence item. Fix the locators below, or challenge it as contested.`)
    }
    counter.forEach((e, i) => lines.push(`  ${i + 1}. ${e.kind}: ${e.check.status}${e.check.reason ? ` — ${e.check.reason}` : ""}`))
    c.updatedAt = now()
    this.db.putClaim(r.id, c)
    this.db.event(r.id, sessionId, "challenge", { id: c.id, newStatus: args.new_status, accepted })
    return lines.join("\n")
  }

  private citedMap(reviewId: string): Map<string, CitedClaim> {
    return new Map(
      this.db.claims(reviewId).map((c) => [c.id, { id: c.id, confidence: c.confidence, status: c.status, hasScenario: !!c.scenario, introduced: c.introduced }]),
    )
  }

  // ── findings gate (FR-F) ───────────────────────────────────

  /** FR-F4: the finding's file/line should be where its claims' verified code evidence is. */
  private locatorMismatch(r: Review, f: SubmittedFinding, cited: string[]): string | null {
    if (!f.file) return null
    const src = this.source(r)
    const path = src.path(f.file) ?? f.file
    const ev = cited.flatMap((id) => this.db.claim(r.id, id)?.evidence ?? []).filter((e) => (e.kind === "code" || e.kind === "diff") && e.check.status === "verified")
    if (!ev.length) return null
    const same = ev.filter((e) => "path" in e && e.path === path)
    if (!same.length) {
      const paths = [...new Set(ev.map((e) => ("path" in e ? e.path : "")))].join(", ")
      return `names ${path}, but its claims' verified evidence is in ${paths}`
    }
    if (f.line === null) return null
    const lines = same.flatMap((e) => e.check.foundAt ?? [])
    if (!lines.length) return null
    const near = lines.some((l) => Math.abs(l - f.line!) <= this.config.quoteSlack)
    return near ? null : `says line ${f.line}, but its claims' verified quote is at ${lines.join(", ")}`
  }

  private problems(f: SubmittedFinding, cited: string[], a: FindingAssessment, mismatch: string | null): string[] {
    const p: string[] = []
    if (!cited.length) p.push("cites no claim: record one with review_claim and add [claim:<id>] to the description")
    if (a.missing.length) p.push(`cites unknown claim(s) ${a.missing.join(", ")}`)
    if (a.refuted.length) p.push(`cites refuted claim(s) ${a.refuted.join(", ")}`)
    if (cited.length && a.overCap) p.push(`${f.severity} is above what its claims support (${a.strongest ?? "none"} → at most ${a.cap})`)
    if (cited.length && a.missingScenario) p.push(`${f.severity} needs a claim with a scenario (given / when / then)`)
    if (mismatch) p.push(mismatch)
    return p
  }

  /**
   * Gate for submit_review_findings. Records every finding; in block mode,
   * rejects the whole submission when any finding has a problem.
   * Returns the note for the tool output, or null when there's no review.
   */
  checkFindings(sessionId: string, raw: unknown): string | null {
    const r = this.active(sessionId)
    if (!r) return null
    const findings = Array.isArray(raw) ? raw.filter(isFinding) : []
    if (!findings.length) return null
    const binding = this.db.binding(sessionId)
    const claims = this.citedMap(r.id)
    const assessed = findings.map((f) => {
      const cited = claimTags(`${f.description}\n${f.root_cause ?? ""}`)
      const a = assessFinding(f.severity, cited, claims, this.config)
      const mismatch = this.locatorMismatch(r, f, cited)
      return { f, cited, a, mismatch, problems: this.problems(f, cited, a, mismatch) }
    })
    const failing = assessed.map((x, i) => ({ ...x, i })).filter((x) => x.problems.length)
    const describe = (x: (typeof failing)[number]) => `  ${x.i + 1}. ${x.f.severity} ${x.f.file ?? ""}${x.f.line ? `:${x.f.line}` : ""} ${x.f.category}: ${x.problems.join("; ")}`

    if (r.mode === "block" && failing.length) {
      this.db.event(r.id, sessionId, "reject", { findings: failing.map((x) => ({ i: x.i, problems: x.problems })) })
      throw new Rejection(
        [`Findings not accepted (${plural(failing.length, "finding")} with problems). Fix them and submit all findings again:`, ...failing.map(describe)].join("\n"),
      )
    }

    let seq = this.db.nextFindingSeq(r.id)
    for (const x of assessed) {
      const rec: FindingRecord = {
        seq: seq++,
        sessionId,
        agent: binding?.agent ?? null,
        finding: x.f,
        cited: x.cited,
        assessment: x.a,
        locatorMismatch: x.mismatch,
        rejected: false,
        at: now(),
      }
      this.db.putFinding(r.id, rec)
    }
    this.db.event(r.id, sessionId, "submit", { count: assessed.length, problems: failing.length })

    const counts = { blocking: 0, advisory: 0, question: 0 }
    for (const x of assessed) counts[x.a.kind]++
    const lines = [
      `[review-harness] ${plural(assessed.length, "finding")} recorded against review ${r.id}: ${counts.blocking} can block, ${counts.advisory} advisory, ${counts.question} question(s) for the author.`,
    ]
    if (failing.length) {
      lines.push(`${plural(failing.length, "finding")} would be rejected in block mode (accepted now: warn mode). Fix and resubmit if you can:`)
      lines.push(...failing.map(describe))
    }
    return lines.join("\n")
  }

  // ── consolidation (FR-G1, FR-G2) ───────────────────────────

  verdictFor(r: Review): { verdict: Verdict; records: FindingRecord[] } {
    const claims = this.citedMap(r.id)
    // Re-assess with the ledger as it is now: challenges after submission count.
    const records = this.db.findings(r.id).map((rec) => ({ ...rec, assessment: assessFinding(rec.finding.severity, rec.cited, claims, this.config) }))
    return { verdict: evidenceVerdict(records.map((x) => x.assessment.kind)), records }
  }

  consolidation(sessionId: string): string | null {
    const r = this.active(sessionId)
    if (!r) return null
    const { verdict, records } = this.verdictFor(r)
    r.evidenceVerdict = verdict
    r.state = "consolidated"
    r.reportPath = this.writeReport(r)
    this.db.saveReview(r)
    this.db.event(r.id, sessionId, "consolidate", { verdict, findings: records.length })
    const by = (k: FindingAssessment["kind"]) => records.filter((x) => x.assessment.kind === k)
    const line = (x: FindingRecord) =>
      `  - ${x.finding.severity} ${x.finding.file ?? "(no file)"}${x.finding.line ? `:${x.finding.line}` : ""} ${x.finding.category}${x.agent ? ` [${x.agent}]` : ""}: ${x.cited.length ? x.cited.map((c) => `claim:${c}`).join(", ") : "no claim"} → ${x.assessment.strongest ?? "unsupported"}`
    const out = [
      `[review-harness] Evidence verdict for ${r.id}: ${verdict}. ${by("blocking").length} blocking, ${by("advisory").length} advisory, ${by("question").length} question(s); ${records.filter((x) => !x.cited.length).length} cite no claim.`,
      "If the consolidated verdict above is stricter than this, it rests on findings without verified evidence. In warn mode this is a note; nothing was changed.",
    ]
    if (by("blocking").length) out.push("Blocking (verified, with a scenario, in the change):", ...by("blocking").map(line))
    const severeUnsupported = records.filter((x) => x.assessment.kind !== "blocking" && (x.finding.severity === "HIGH" || x.finding.severity === "CRITICAL"))
    if (severeUnsupported.length) out.push("HIGH/CRITICAL without the evidence to block:", ...severeUnsupported.map(line))
    if (by("question").length) out.push("Questions for the author, not defects (no verified evidence):", ...by("question").map(line))
    out.push(`Report: ${r.reportPath}`)
    return out.join("\n")
  }

  // ── render annotation (FR-G3, FR-G4; warn-mode form, SPEC §3.13) ──

  renderNote(sessionId: string, outputText: string): string | null {
    const r = this.active(sessionId)
    if (!r) return null
    let parsed: { findings?: { id?: string; severity?: Severity; file?: string | null; line?: number | null; title?: string; change?: string; check?: string }[] }
    try {
      parsed = JSON.parse(outputText)
    } catch {
      return null
    }
    const rendered = Array.isArray(parsed.findings) ? parsed.findings : []
    if (!rendered.length) return null
    const claims = this.db.claims(r.id)
    const cited = this.citedMap(r.id)
    const records = this.verdictFor(r).records
    const src = this.source(r)
    const rows = rendered.map((f) => {
      const tags = claimTags(`${f.title ?? ""}\n${f.change ?? ""}\n${f.check ?? ""}`)
      let a: FindingAssessment | null = tags.length && f.severity ? assessFinding(f.severity, tags, cited, this.config) : null
      if (!a && f.file) {
        const path = src.path(f.file) ?? f.file
        const rec = records.find((x) => x.finding.file && (src.path(x.finding.file) ?? x.finding.file) === path && x.finding.line === (f.line ?? null))
        if (rec) a = rec.assessment
        else if (f.severity) {
          const near = claims.filter((c) =>
            c.evidence.some(
              (e) => e.kind === "code" && e.path === path && e.check.status === "verified" && (f.line == null || (e.check.foundAt ?? []).some((l) => Math.abs(l - f.line!) <= this.config.quoteSlack)),
            ),
          )
          if (near.length) a = assessFinding(f.severity, near.map((c) => c.id), cited, this.config)
        }
      }
      return { f, a }
    })
    const order = { blocking: 0, advisory: 1, question: 2 } as const
    const sorted = [...rows].sort((x, y) => (x.a ? order[x.a.kind] : 3) - (y.a ? order[y.a.kind] : 3))
    const lines = [`[review-harness] Evidence behind these findings (a note for you, not part of the review body):`]
    for (const { f, a } of sorted) {
      const label = f.id ?? f.title ?? "?"
      lines.push(`  - ${label} ${f.severity ?? ""}: ${a ? `${a.strongest ?? "unsupported"} → ${a.kind}${a.overCap ? `, severity above ${a.cap}` : ""}` : "no matching claim"}`)
    }
    const questions = rows.filter((x) => !x.a || x.a.kind === "question").length
    if (questions) lines.push(`${plural(questions, "finding")} have no verified evidence. Consider posting them as questions for the author rather than defects.`)
    return lines.join("\n")
  }

  // ── status ─────────────────────────────────────────────────

  private counts(r: Review) {
    const claims = this.db.claims(r.id)
    const live = claims.filter((c) => c.status !== "refuted")
    const eff = live.map((c) => effectiveConfidence(c.confidence, c.status))
    const findings = this.db.findings(r.id)
    return {
      verified: eff.filter((c) => c === "verified").length,
      likely: eff.filter((c) => c === "likely").length,
      speculative: eff.filter((c) => c === "speculative").length,
      refuted: claims.length - live.length,
      findings: findings.length,
      uncited: findings.filter((f) => !f.cited.length).length,
    }
  }

  /** ≤5-line header for bound sessions (FR-S1). */
  header(sessionId: string): string | null {
    const r = this.active(sessionId)
    if (!r) return null
    const n = this.counts(r)
    return [
      `[review-harness] review ${r.id} · ${r.uncommitted ? "uncommitted changes on " : ""}head ${r.headSha.slice(0, 12)} · ${r.mode} mode`,
      `claims: ${n.verified} verified, ${n.likely} likely, ${n.speculative} speculative${n.refuted ? ` (${n.refuted} refuted)` : ""} · findings: ${n.findings}${n.uncited ? ` (${n.uncited} uncited)` : ""}`,
      "Record each claim with review_claim (quote the code at the cited lines), then cite it as [claim:<id>] in the finding's description.",
    ].join("\n")
  }

  /** Corroborating claim ids per claim (FR-C7). */
  corroboration(claims: Claim[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    for (const a of claims) {
      const peers = claims.filter(
        (b) => b.id !== a.id && b.sessionId !== a.sessionId && b.status !== "refuted" && a.category.toLowerCase() === b.category.toLowerCase() && codeOverlaps(a.evidence, b.evidence, this.config.quoteSlack),
      )
      if (peers.length) out.set(a.id, peers.map((p) => p.id))
    }
    return out
  }

  statusText(r: Review): string {
    const claims = this.db.claims(r.id)
    const corr = this.corroboration(claims)
    const lines = [
      `Review ${r.id} (${r.kind}${r.prNumber !== null ? ` #${r.prNumber}` : ""}), ${r.state}, ${r.mode} mode`,
      `base ${r.baseSha.slice(0, 12)} → head ${r.headSha.slice(0, 12)}${r.uncommitted ? " + uncommitted changes" : ""}; ${plural(r.diffFiles, "changed file")}`,
      "",
      "| claim | run | confidence | status | in change | scenario | corroborated by | assertion |",
      "|---|---|---|---|---|---|---|---|",
    ]
    for (const c of claims) {
      lines.push(
        `| [claim:${c.id}] | ${c.agent ?? "-"} | ${c.confidence} | ${c.status} | ${c.introduced === null ? "?" : c.introduced ? "yes" : "no"} | ${c.scenario ? "yes" : "no"} | ${(corr.get(c.id) ?? []).join(", ") || "-"} | ${c.assertion.replace(/\|/g, "\\|").slice(0, 120)} |`,
      )
    }
    if (!claims.length) lines.push("| (none yet) |  |  |  |  |  |  |  |")
    const n = this.counts(r)
    lines.push("", `${plural(n.findings, "finding")} submitted, ${n.uncited} citing no claim.`)
    if (r.evidenceVerdict) lines.push(`Evidence verdict at consolidation: ${r.evidenceVerdict}.`)
    return lines.join("\n")
  }

  status(sessionId: string): string {
    return this.statusText(this.require(sessionId))
  }

  compaction(sessionId: string): string | null {
    const r = this.active(sessionId)
    return r ? `Review harness state (authoritative; from opencode-review-harness):\n${this.statusText(r)}` : null
  }

  // ── close, report, calibration (FR-R) ──────────────────────

  private writeReport(r: Review): string {
    const path = join(r.dir, "report.md")
    const { verdict, records } = this.verdictFor(r)
    const claims = this.db.claims(r.id)
    writeFileSync(path, renderReport(r, claims, records, verdict, this.corroboration(claims)))
    return path
  }

  private writeCalibration(r: Review): void {
    if (r.calibrationWritten) return
    const claims = this.db.claims(r.id)
    const records = this.verdictFor(r).records
    const file = isAbsolute(this.config.calibrationFile) ? this.config.calibrationFile : join(this.config.stateDir, this.config.calibrationFile)
    mkdirSync(join(file, ".."), { recursive: true })
    for (const b of this.db.bindings(r.id)) {
      const mine = claims.filter((c) => c.sessionId === b.sessionId)
      const found = records.filter((f) => f.sessionId === b.sessionId)
      if (!mine.length && !found.length) continue
      const rec = {
        at: now(),
        review: r.id,
        repo: basename(r.worktree),
        head: r.headSha,
        kind: r.kind,
        mode: r.mode,
        agent: b.agent,
        model: b.model,
        claims: mine.length,
        verified: mine.filter((c) => c.confidence === "verified").length,
        likely: mine.filter((c) => c.confidence === "likely").length,
        speculative: mine.filter((c) => c.confidence === "speculative").length,
        contested: mine.filter((c) => c.status === "contested").length,
        refuted: mine.filter((c) => c.status === "refuted").length,
        findings: found.length,
        uncited: found.filter((f) => !f.cited.length).length,
        overCap: found.filter((f) => f.assessment.overCap).length,
        blocking: found.filter((f) => f.assessment.kind === "blocking").length,
        advisory: found.filter((f) => f.assessment.kind === "advisory").length,
        questions: found.filter((f) => f.assessment.kind === "question").length,
      }
      appendFileSync(file, `${JSON.stringify(rec)}\n`)
    }
    r.calibrationWritten = true
  }

  /** Closes the session's review: report, calibration records. */
  close(sessionId: string): string {
    const r = this.require(sessionId)
    return this.closeReview(r, sessionId)
  }

  closeReview(r: Review, sessionId: string): string {
    if (!r.evidenceVerdict) r.evidenceVerdict = this.verdictFor(r).verdict
    r.reportPath = this.writeReport(r)
    this.writeCalibration(r)
    r.state = "closed"
    this.db.saveReview(r)
    this.db.event(r.id, sessionId, "close", { verdict: r.evidenceVerdict })
    this.sources.delete(r.id)
    return `[review-harness] Review ${r.id} closed. Evidence verdict: ${r.evidenceVerdict}. Report: ${r.reportPath}`
  }

  /** The opening session went idle after consolidation: close (SPEC FR-R2). */
  idle(sessionId: string): void {
    const r = this.active(sessionId)
    if (r && r.state === "consolidated" && r.ownerSession === sessionId) this.closeReview(r, sessionId)
  }
}
