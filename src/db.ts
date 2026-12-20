import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { Confidence, Severity } from "./config"
import type { ClaimStatus, FindingAssessment } from "./ledger"
import type { CheckedEvidence } from "./verify"

export function now(): string {
  return new Date().toISOString()
}

/** SPEC §3.3. */
export interface Review {
  id: string
  worktree: string
  kind: "pr" | "local" | "spec"
  baseSha: string
  headSha: string
  /** Local review of uncommitted changes: evidence is checked against the work tree (SPEC §3.13). */
  uncommitted: boolean
  prNumber: number | null
  mode: "warn" | "block"
  state: "open" | "consolidated" | "closed"
  ownerSession: string
  openedBy: "explicit" | "auto"
  /** Where the stored diff and issue text live. */
  dir: string
  hasIssue: boolean
  diffFiles: number
  /** Last evidence verdict computed at consolidation. */
  evidenceVerdict: string | null
  reportPath: string | null
  calibrationWritten: boolean
  createdAt: string
  updatedAt: string
}

export interface Scenario {
  given: string
  when: string
  then: string
}

export interface ClaimEvent {
  at: string
  sessionId: string
  kind: "recorded" | "updated" | "challenged"
  detail: string
}

export interface Claim {
  id: string
  sessionId: string
  agent: string | null
  assertion: string
  scenario: Scenario | null
  category: string
  evidence: CheckedEvidence[]
  confidence: Confidence
  status: ClaimStatus
  introduced: boolean | null
  /** The model's own value for `introduced`, when it gave one and it disagrees (FR-C5). */
  introducedClaimed: boolean | null
  history: ClaimEvent[]
  challenges: { at: string; sessionId: string; newStatus: "refuted" | "contested"; counter: CheckedEvidence[]; accepted: boolean }[]
  createdAt: string
  updatedAt: string
}

/** A finding as `submit_review_findings` received it (review-dispatch's RunFindingSchema). */
export interface SubmittedFinding {
  severity: Severity
  category: string
  description: string
  root_cause: string
  file: string | null
  line: number | null
}

export interface FindingRecord {
  seq: number
  sessionId: string
  agent: string | null
  finding: SubmittedFinding
  cited: string[]
  assessment: FindingAssessment
  locatorMismatch: string | null
  rejected: boolean
  at: string
}

export interface Binding {
  sessionId: string
  reviewId: string
  agent: string | null
  model: string | null
}

export class ReviewDb {
  readonly db: Database

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        worktree TEXT NOT NULL,
        state TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        agent TEXT,
        model TEXT
      );
      CREATE TABLE IF NOT EXISTS claims (
        review_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (review_id, id)
      );
      CREATE TABLE IF NOT EXISTS findings (
        review_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (review_id, seq)
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `)
  }

  close(): void {
    this.db.close()
  }

  insertReview(r: Review): void {
    this.db.query("INSERT INTO reviews (id, worktree, state, data) VALUES (?, ?, ?, ?)").run(r.id, r.worktree, r.state, JSON.stringify(r))
  }
  saveReview(r: Review): void {
    r.updatedAt = now()
    this.db.query("UPDATE reviews SET state = ?, data = ? WHERE id = ?").run(r.state, JSON.stringify(r), r.id)
  }
  review(id: string): Review | null {
    const row = this.db.query<{ data: string }, [string]>("SELECT data FROM reviews WHERE id = ?").get(id)
    return row ? (JSON.parse(row.data) as Review) : null
  }
  idExists(id: string): boolean {
    return !!this.db.query("SELECT 1 FROM reviews WHERE id = ?").get(id)
  }

  bind(b: Binding): void {
    this.db.query("INSERT OR REPLACE INTO sessions (session_id, review_id, agent, model) VALUES (?, ?, ?, ?)").run(b.sessionId, b.reviewId, b.agent, b.model)
  }
  unbind(sessionId: string): void {
    this.db.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId)
  }
  binding(sessionId: string): Binding | null {
    const row = this.db
      .query<{ session_id: string; review_id: string; agent: string | null; model: string | null }, [string]>(
        "SELECT session_id, review_id, agent, model FROM sessions WHERE session_id = ?",
      )
      .get(sessionId)
    return row ? { sessionId: row.session_id, reviewId: row.review_id, agent: row.agent, model: row.model } : null
  }
  bindings(reviewId: string): Binding[] {
    return this.db
      .query<{ session_id: string; review_id: string; agent: string | null; model: string | null }, [string]>(
        "SELECT session_id, review_id, agent, model FROM sessions WHERE review_id = ? ORDER BY rowid",
      )
      .all(reviewId)
      .map((r) => ({ sessionId: r.session_id, reviewId: r.review_id, agent: r.agent, model: r.model }))
  }

  putClaim(reviewId: string, c: Claim): void {
    this.db.query("INSERT OR REPLACE INTO claims (review_id, id, data) VALUES (?, ?, ?)").run(reviewId, c.id, JSON.stringify(c))
  }
  claim(reviewId: string, id: string): Claim | null {
    const row = this.db.query<{ data: string }, [string, string]>("SELECT data FROM claims WHERE review_id = ? AND id = ?").get(reviewId, id)
    return row ? (JSON.parse(row.data) as Claim) : null
  }
  claims(reviewId: string): Claim[] {
    return this.db
      .query<{ data: string }, [string]>("SELECT data FROM claims WHERE review_id = ? ORDER BY rowid")
      .all(reviewId)
      .map((r) => JSON.parse(r.data) as Claim)
  }

  nextFindingSeq(reviewId: string): number {
    const row = this.db.query<{ n: number | null }, [string]>("SELECT MAX(seq) AS n FROM findings WHERE review_id = ?").get(reviewId)
    return (row?.n ?? 0) + 1
  }
  putFinding(reviewId: string, f: FindingRecord): void {
    this.db.query("INSERT OR REPLACE INTO findings (review_id, seq, data) VALUES (?, ?, ?)").run(reviewId, f.seq, JSON.stringify(f))
  }
  findings(reviewId: string): FindingRecord[] {
    return this.db
      .query<{ data: string }, [string]>("SELECT data FROM findings WHERE review_id = ? ORDER BY seq")
      .all(reviewId)
      .map((r) => JSON.parse(r.data) as FindingRecord)
  }

  event(reviewId: string, sessionId: string, kind: string, detail: unknown): void {
    this.db.query("INSERT INTO events (review_id, session_id, kind, detail, at) VALUES (?, ?, ?, ?, ?)").run(reviewId, sessionId, kind, JSON.stringify(detail), now())
  }
  events(reviewId: string): { kind: string; detail: unknown; at: string; session_id: string }[] {
    return this.db
      .query<{ kind: string; detail: string; at: string; session_id: string }, [string]>(
        "SELECT kind, detail, at, session_id FROM events WHERE review_id = ? ORDER BY seq",
      )
      .all(reviewId)
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) }))
  }
}
