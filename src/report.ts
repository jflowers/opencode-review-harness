import type { Claim, FindingRecord, Review } from "./db"
import type { Verdict } from "./ledger"

function cell(s: string, max = 160): string {
  const t = s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** FR-R2: the review's record, written at consolidation and at close. */
export function renderReport(r: Review, claims: Claim[], findings: FindingRecord[], verdict: Verdict, corroboration: Map<string, string[]>): string {
  const out: string[] = []
  out.push(`# Review ${r.id}`, "")
  out.push(`- Kind: ${r.kind}${r.prNumber !== null ? ` (PR #${r.prNumber})` : ""}`)
  out.push(`- Base: \`${r.baseSha}\``)
  out.push(`- Head: \`${r.headSha}\`${r.uncommitted ? " plus uncommitted changes (evidence checked against the work tree)" : ""}`)
  out.push(`- Mode: ${r.mode}; opened ${r.openedBy === "auto" ? "automatically on dispatch" : "with review_open"}`)
  out.push(`- Evidence verdict: **${verdict}**`, "")

  out.push("## Claims", "")
  if (!claims.length) out.push("None recorded.", "")
  for (const c of claims) {
    out.push(`### claim:${c.id}: ${cell(c.assertion, 300)}`, "")
    out.push(`- Run: ${c.agent ?? "unknown"}; category ${c.category}`)
    out.push(`- Confidence: ${c.confidence}; status: ${c.status}; in the change: ${c.introduced === null ? "unknown" : c.introduced ? "yes" : "no"}`)
    const corr = corroboration.get(c.id)
    if (corr?.length) out.push(`- Corroborated by: ${corr.map((id) => `claim:${id}`).join(", ")}`)
    if (c.scenario) out.push(`- Scenario: given ${c.scenario.given}; when ${c.scenario.when}; then ${c.scenario.then}`)
    out.push("- Evidence:")
    for (const e of c.evidence) {
      const where = "path" in e && e.path ? ` \`${e.path}${e.kind === "code" ? `:${e.lines ? e.lines.join("-") : e.line}` : ""}\`` : e.kind === "ref" ? ` ${e.locator}` : ""
      out.push(`  - ${e.kind}${where} (${e.relation}): ${e.check.status}${e.check.reason ? `: ${e.check.reason}` : ""}`)
    }
    for (const ch of c.challenges) {
      out.push(`- Challenge (${ch.at}): ${ch.newStatus}, ${ch.accepted ? "accepted" : "not accepted"}; counter-evidence ${ch.counter.map((e) => `${e.kind} ${e.check.status}`).join(", ")}`)
    }
    out.push("")
  }

  out.push("## Findings", "")
  if (!findings.length) out.push("None submitted.", "")
  else {
    out.push("| # | run | severity | where | cites | evidence | counts as |", "|---|---|---|---|---|---|---|")
    for (const f of findings) {
      const a = f.assessment
      const notes = [a.overCap ? `above cap ${a.cap}` : "", a.missingScenario ? "no scenario" : "", f.locatorMismatch ?? ""].filter(Boolean).join("; ")
      out.push(
        `| ${f.seq} | ${f.agent ?? "-"} | ${f.finding.severity} | ${cell(`${f.finding.file ?? "-"}${f.finding.line ? `:${f.finding.line}` : ""}`, 80)} | ${f.cited.join(", ") || "none"} | ${a.strongest ?? "unsupported"}${notes ? ` (${cell(notes, 120)})` : ""} | ${a.kind} |`,
      )
    }
    out.push("")
  }
  return out.join("\n")
}
