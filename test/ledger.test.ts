import { expect, test } from "bun:test"
import { DEFAULTS } from "../src/config"
import { assessFinding, type CitedClaim, claimTags, deriveConfidence, deriveIntroduced, evidenceVerdict } from "../src/ledger"
import type { CheckedEvidence } from "../src/verify"

const ev = (kind: string, status: "verified" | "failed" | "unchecked", relation: "supports" | "contradicts" = "supports", introduced?: boolean) =>
  ({ kind, path: "a.ts", line: 1, quote: "q", relation, check: { status, introduced } }) as unknown as CheckedEvidence

test("confidence is derived from verified evidence", () => {
  expect(deriveConfidence([ev("code", "verified")])).toBe("verified")
  expect(deriveConfidence([ev("diff", "verified")])).toBe("verified")
  expect(deriveConfidence([ev("rule", "verified"), ev("code", "failed")])).toBe("likely")
  expect(deriveConfidence([ev("issue", "verified")])).toBe("likely")
  expect(deriveConfidence([ev("code", "failed"), ev("ref", "unchecked")])).toBe("speculative")
  expect(deriveConfidence([ev("code", "verified"), ev("code", "verified", "contradicts")])).toBe("likely")
  expect(deriveConfidence([ev("code", "verified", "contradicts")])).toBe("speculative")
})

test("introduced comes from verified supporting code", () => {
  expect(deriveIntroduced([ev("code", "verified", "supports", false), ev("diff", "verified", "supports", true)])).toBe(true)
  expect(deriveIntroduced([ev("code", "verified", "supports", false)])).toBe(false)
  expect(deriveIntroduced([ev("rule", "verified")])).toBeNull()
})

test("claim tags skip fenced code and dedupe", () => {
  expect(claimTags("see [claim:c1] and [claim: c2] and [claim:c1]")).toEqual(["c1", "c2"])
  expect(claimTags("```\n[claim:c9]\n```\nreal [claim:c3]")).toEqual(["c3"])
  expect(claimTags("no tags")).toEqual([])
})

const claims = new Map<string, CitedClaim>([
  ["v", { id: "v", confidence: "verified", status: "open", hasScenario: true, introduced: true }],
  ["vold", { id: "vold", confidence: "verified", status: "open", hasScenario: true, introduced: false }],
  ["vns", { id: "vns", confidence: "verified", status: "open", hasScenario: false, introduced: true }],
  ["l", { id: "l", confidence: "likely", status: "open", hasScenario: true, introduced: null }],
  ["s", { id: "s", confidence: "speculative", status: "open", hasScenario: false, introduced: null }],
  ["vc", { id: "vc", confidence: "verified", status: "contested", hasScenario: true, introduced: true }],
  ["r", { id: "r", confidence: "verified", status: "refuted", hasScenario: true, introduced: true }],
])

test("severity caps, scenarios and what a finding counts as", () => {
  expect(assessFinding("HIGH", ["v"], claims, DEFAULTS)).toMatchObject({ strongest: "verified", overCap: false, missingScenario: false, kind: "blocking" })
  expect(assessFinding("HIGH", ["vold"], claims, DEFAULTS).kind).toBe("advisory") // D8
  expect(assessFinding("HIGH", ["vns"], claims, DEFAULTS)).toMatchObject({ missingScenario: true, kind: "advisory" })
  expect(assessFinding("MEDIUM", ["vns"], claims, DEFAULTS)).toMatchObject({ missingScenario: false, kind: "advisory" })
  expect(assessFinding("HIGH", ["l"], claims, DEFAULTS)).toMatchObject({ cap: "MEDIUM", overCap: true, kind: "advisory" })
  expect(assessFinding("MEDIUM", ["s"], claims, DEFAULTS)).toMatchObject({ cap: "LOW", overCap: true, kind: "question" })
  expect(assessFinding("HIGH", ["vc"], claims, DEFAULTS)).toMatchObject({ strongest: "likely", overCap: true, kind: "advisory" })
  expect(assessFinding("LOW", ["r"], claims, DEFAULTS)).toMatchObject({ strongest: null, refuted: ["r"], kind: "question" })
  expect(assessFinding("LOW", ["zz"], claims, DEFAULTS)).toMatchObject({ missing: ["zz"], kind: "question" })
  expect(assessFinding("CRITICAL", ["s", "v"], claims, DEFAULTS).kind).toBe("blocking")
})

test("evidence verdict", () => {
  expect(evidenceVerdict(["question", "blocking"])).toBe("REQUEST CHANGES")
  expect(evidenceVerdict(["question", "advisory"])).toBe("APPROVE WITH ADVISORIES")
  expect(evidenceVerdict(["question"])).toBe("APPROVE")
  expect(evidenceVerdict([])).toBe("APPROVE")
})
