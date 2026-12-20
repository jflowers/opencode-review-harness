import type { ReviewConfig } from "./config"
import { type DiffIndex, touchesAdded } from "./diff"
import type { FileRead } from "./git"

/** Evidence as a Divisor submits it (SPEC FR-C2). Phase 2 adds `run` and `tool`. */
export type Evidence =
  | { kind: "code"; path: string; line?: number; lines?: [number, number]; quote: string; relation?: Relation }
  | { kind: "diff"; path: string; quote: string; relation?: Relation }
  | { kind: "rule"; path?: string; quote: string; relation?: Relation }
  | { kind: "spec"; path: string; quote: string; relation?: Relation }
  | { kind: "issue"; quote: string; relation?: Relation }
  | { kind: "ref"; locator: string; observation: string; relation?: Relation }

export type Relation = "supports" | "contradicts"

export interface Check {
  status: "verified" | "failed" | "unchecked"
  reason?: string
  /** Lines (1-based, at the reviewed head) where the quote starts, when found. */
  foundAt?: number[]
  /** For code/diff: whether the cited text is something the diff added or removed. */
  introduced?: boolean
}

export type CheckedEvidence = Evidence & { relation: Relation; check: Check }

/** What evidence is checked against: the reviewed commit, never the session's view of the tree. */
export interface ReviewSource {
  /** File content at the reviewed head (or the work tree, for an uncommitted local review). */
  read(path: string): FileRead
  /** Repo-relative path, or null when it escapes the tree. */
  path(p: string): string | null
  diff: DiffIndex
  issue: string | null
  /** Where `rule` evidence without a path is looked for. */
  ruleSources: string[]
}

// ── normalization ────────────────────────────────────────────

function normLine(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

/** A diff marker at the start of every non-blank line of a quote (copied from a diff view). */
function stripDiffMarkers(quote: string): string | null {
  const lines = quote.split("\n")
  const marked = lines.filter((l) => l.trim() !== "")
  if (!marked.length || !marked.every((l) => /^[+\- ]/.test(l))) return null
  return lines.map((l) => (/^[+\- ]/.test(l) ? l.slice(1) : l)).join("\n")
}

export function normalizeQuote(quote: string): string {
  return quote
    .split("\n")
    .map(normLine)
    .filter((l) => l !== "")
    .join(" ")
}

/** Joined, whitespace-normalized text with a map from character offset back to line number. */
interface Flat {
  text: string
  /** starts[i] = offset in `text` where source line lineOf[i] begins. */
  starts: number[]
  lineOf: number[]
}

function flatten(lines: string[], firstLine = 1): Flat {
  let text = ""
  const starts: number[] = []
  const lineOf: number[] = []
  lines.forEach((raw, i) => {
    const l = normLine(raw)
    if (l === "") return
    if (text !== "") text += " "
    starts.push(text.length)
    lineOf.push(firstLine + i)
    text += l
  })
  return { text, starts, lineOf }
}

function lineAt(flat: Flat, offset: number): number {
  let lo = 0
  let hi = flat.starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (flat.starts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return flat.lineOf[lo] ?? 1
}

/** Every occurrence of the quote: start and end line. */
export function findQuote(text: string, quote: string): { start: number; end: number }[] {
  const flat = flatten(text.split("\n"))
  const out: { start: number; end: number }[] = []
  for (const candidate of [quote, stripDiffMarkers(quote)]) {
    if (candidate === null) continue
    const q = normalizeQuote(candidate)
    if (!q) continue
    let i = flat.text.indexOf(q)
    while (i !== -1) {
      out.push({ start: lineAt(flat, i), end: lineAt(flat, i + q.length - 1) })
      i = flat.text.indexOf(q, i + 1)
    }
    if (out.length) break
  }
  return out
}

function containsQuote(texts: string[], quote: string): boolean {
  const hay = flatten(texts).text
  for (const candidate of [quote, stripDiffMarkers(quote)]) {
    if (candidate === null) continue
    const q = normalizeQuote(candidate)
    if (q && hay.includes(q)) return true
  }
  return false
}

// ── checks ───────────────────────────────────────────────────

function tooShort(quote: string, cfg: ReviewConfig): boolean {
  const s = stripDiffMarkers(quote) ?? quote
  return normalizeQuote(s).length < cfg.minQuoteChars
}

function short(cfg: ReviewConfig): Check {
  return { status: "unchecked", reason: `quote shorter than ${cfg.minQuoteChars} characters; quote a distinctive line` }
}

function checkCode(e: Extract<Evidence, { kind: "code" }>, src: ReviewSource, cfg: ReviewConfig): Check {
  const path = src.path(e.path)
  if (!path) return { status: "failed", reason: `${e.path} is not a path inside the repository` }
  const range: [number, number] | null = e.lines ?? (e.line !== undefined ? [e.line, e.line] : null)
  if (!range) return { status: "failed", reason: "code evidence needs `line` or `lines`" }
  if (tooShort(e.quote, cfg)) return short(cfg)
  const file = src.read(path)
  if (!file.ok) return { status: "failed", reason: file.reason }
  const hits = findQuote(file.text, e.quote)
  if (!hits.length) return { status: "failed", reason: `quote not found in ${path}` }
  const [a, b] = range[0] <= range[1] ? range : [range[1], range[0]]
  const inWindow = hits.filter((h) => h.start >= a - cfg.quoteSlack && h.start <= b + cfg.quoteSlack)
  const foundAt = hits.map((h) => h.start)
  if (!inWindow.length) {
    return { status: "failed", reason: `quote is at line ${foundAt.join(", ")} of ${path}, not ${a === b ? a : `${a}-${b}`}`, foundAt }
  }
  const fd = src.diff.get(path)
  const introduced = inWindow.some((h) => touchesAdded(fd, h.start, h.end))
  return { status: "verified", foundAt: inWindow.map((h) => h.start), introduced }
}

function checkDiff(e: Extract<Evidence, { kind: "diff" }>, src: ReviewSource, cfg: ReviewConfig): Check {
  const path = src.path(e.path)
  if (!path) return { status: "failed", reason: `${e.path} is not a path inside the repository` }
  if (tooShort(e.quote, cfg)) return short(cfg)
  const fd = src.diff.get(path)
  if (!fd) return { status: "failed", reason: `${path} is not changed by the reviewed diff` }
  if (containsQuote(fd.addedText, e.quote) || containsQuote(fd.removedText, e.quote)) return { status: "verified", introduced: true }
  return { status: "failed", reason: `quote not found on the added or removed lines of ${path}` }
}

function checkInFile(path: string, quote: string, src: ReviewSource): Check {
  const file = src.read(path)
  if (!file.ok) return { status: "failed", reason: file.reason }
  const hits = findQuote(file.text, quote)
  return hits.length ? { status: "verified", foundAt: hits.map((h) => h.start) } : { status: "failed", reason: `quote not found in ${path}` }
}

function checkRule(e: Extract<Evidence, { kind: "rule" }>, src: ReviewSource, cfg: ReviewConfig): Check {
  if (tooShort(e.quote, cfg)) return short(cfg)
  if (e.path !== undefined) {
    const path = src.path(e.path)
    if (!path) return { status: "failed", reason: `${e.path} is not a path inside the repository` }
    return checkInFile(path, e.quote, src)
  }
  for (const p of src.ruleSources) {
    const c = checkInFile(p, e.quote, src)
    if (c.status === "verified") return { ...c, reason: `found in ${p}` }
  }
  return { status: "failed", reason: `quote not found in ${src.ruleSources.join(", ")}; name the file with \`path\`` }
}

function checkSpec(e: Extract<Evidence, { kind: "spec" }>, src: ReviewSource, cfg: ReviewConfig): Check {
  const path = src.path(e.path)
  if (!path) return { status: "failed", reason: `${e.path} is not a path inside the repository` }
  if (tooShort(e.quote, cfg)) return short(cfg)
  return checkInFile(path, e.quote, src)
}

function checkIssue(e: Extract<Evidence, { kind: "issue" }>, src: ReviewSource, cfg: ReviewConfig): Check {
  if (src.issue === null) return { status: "unchecked", reason: "no issue text was given to this review" }
  if (tooShort(e.quote, cfg)) return short(cfg)
  return containsQuote(src.issue.split("\n"), e.quote) ? { status: "verified" } : { status: "failed", reason: "quote not found in the issue text" }
}

/** Checks one evidence item against the pinned review source (SPEC §3.4). */
export function checkEvidence(e: Evidence, src: ReviewSource, cfg: ReviewConfig): CheckedEvidence {
  const relation: Relation = e.relation ?? "supports"
  let check: Check
  try {
    switch (e.kind) {
      case "code":
        check = checkCode(e, src, cfg)
        break
      case "diff":
        check = checkDiff(e, src, cfg)
        break
      case "rule":
        check = checkRule(e, src, cfg)
        break
      case "spec":
        check = checkSpec(e, src, cfg)
        break
      case "issue":
        check = checkIssue(e, src, cfg)
        break
      case "ref":
        check = { status: "unchecked", reason: "references are recorded as given, not checked" }
        break
    }
  } catch (err) {
    check = { status: "unchecked", reason: `check failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  return { ...e, relation, check } as CheckedEvidence
}
