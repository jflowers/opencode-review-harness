import { expect, test } from "bun:test"
import { DEFAULTS } from "../src/config"
import { parseDiff, touchesAdded } from "../src/diff"
import { checkEvidence, findQuote, normalizeQuote, type ReviewSource } from "../src/verify"

const FILE = ["function a() {", "  const x = compute(1)", "  if (x > 10) {", "    return   x * 2", "  }", "  return 0", "}"].join("\n")

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,6 +1,7 @@
 function a() {
   const x = compute(1)
-  if (x > 5) {
+  if (x > 10) {
     return   x * 2
   }
   return 0
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const ADDED_CONSTANT = 1
+export const OTHER_CONSTANT = 2
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
--- a/src/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-export const REMOVED_THING = 1
`

function src(files: Record<string, string>, issue: string | null = null): ReviewSource {
  return {
    read: (p) => (p in files ? { ok: true, text: files[p]! } : { ok: false, reason: `${p} does not exist at abc` }),
    path: (p) => p.replace(/^[ab]\//, ""),
    diff: parseDiff(DIFF),
    issue,
    ruleSources: ["AGENTS.md"],
  }
}

test("normalizeQuote collapses whitespace and blank lines", () => {
  expect(normalizeQuote("  if (x  >\t10) {\n\n    return x\n")).toBe("if (x > 10) { return x")
})

test("findQuote reports start and end lines, across lines and whitespace", () => {
  expect(findQuote(FILE, "return x * 2")).toEqual([{ start: 4, end: 4 }])
  expect(findQuote(FILE, "if (x > 10) {\n return x * 2")).toEqual([{ start: 3, end: 4 }])
  expect(findQuote(FILE, "+  if (x > 10) {\n+    return x * 2")).toEqual([{ start: 3, end: 4 }])
  expect(findQuote(FILE, "return 1")).toEqual([])
})

test("parseDiff: added lines, new and deleted files", () => {
  const d = parseDiff(DIFF)
  expect([...d.get("src/a.ts")!.added]).toEqual([3])
  expect(d.get("src/a.ts")!.removedText).toEqual(["  if (x > 5) {"])
  expect([...d.get("src/new.ts")!.added]).toEqual([1, 2])
  expect(d.get("src/gone.ts")!.deleted).toBe(true)
  expect(touchesAdded(d.get("src/a.ts"), 2, 4)).toBe(true)
  expect(touchesAdded(d.get("src/a.ts"), 4, 6)).toBe(false)
})

test("code evidence: verified within slack, failed with the real location, unchecked when too short", () => {
  const s = src({ "src/a.ts": FILE })
  const ok = checkEvidence({ kind: "code", path: "src/a.ts", line: 3, quote: "if (x > 10) {" }, s, DEFAULTS)
  expect(ok.check).toEqual({ status: "verified", foundAt: [3], introduced: true })
  const old = checkEvidence({ kind: "code", path: "src/a.ts", line: 6, quote: "return 0\n}" }, s, DEFAULTS)
  expect(old.check.status).toBe("unchecked") // "return 0 }" is 10 chars
  const pre = checkEvidence({ kind: "code", path: "src/a.ts", line: 2, quote: "const x = compute(1)" }, s, DEFAULTS)
  expect(pre.check).toMatchObject({ status: "verified", introduced: false })
  const far = checkEvidence({ kind: "code", path: "src/a.ts", line: 40, quote: "const x = compute(1)" }, s, DEFAULTS)
  expect(far.check.status).toBe("failed")
  expect(far.check.reason).toContain("line 2")
  const missing = checkEvidence({ kind: "code", path: "src/b.ts", line: 1, quote: "const x = compute(1)" }, s, DEFAULTS)
  expect(missing.check).toMatchObject({ status: "failed", reason: "src/b.ts does not exist at abc" })
  const noLine = checkEvidence({ kind: "code", path: "src/a.ts", quote: "const x = compute(1)" }, s, DEFAULTS)
  expect(noLine.check.status).toBe("failed")
  expect(ok.relation).toBe("supports")
})

test("diff evidence matches added or removed lines only", () => {
  const s = src({})
  expect(checkEvidence({ kind: "diff", path: "src/a.ts", quote: "if (x > 5) {" }, s, DEFAULTS).check.status).toBe("verified")
  expect(checkEvidence({ kind: "diff", path: "b/src/new.ts", quote: "export const ADDED_CONSTANT = 1" }, s, DEFAULTS).check.status).toBe("verified")
  expect(checkEvidence({ kind: "diff", path: "src/a.ts", quote: "const x = compute(1)" }, s, DEFAULTS).check.status).toBe("failed")
  expect(checkEvidence({ kind: "diff", path: "src/other.ts", quote: "const x = compute(1)" }, s, DEFAULTS).check.reason).toContain("not changed")
})

test("rule, spec, issue and ref evidence", () => {
  const s = src({ "AGENTS.md": "- Never log secrets to stdout.\n", "specs/x.md": "The API returns 429 when over quota." }, "Please cap page sizes at 500.")
  expect(checkEvidence({ kind: "rule", quote: "Never log secrets to stdout." }, s, DEFAULTS).check).toMatchObject({ status: "verified", reason: "found in AGENTS.md" })
  expect(checkEvidence({ kind: "rule", quote: "Always use tabs for indentation." }, s, DEFAULTS).check.status).toBe("failed")
  expect(checkEvidence({ kind: "spec", path: "specs/x.md", quote: "returns 429 when over quota" }, s, DEFAULTS).check.status).toBe("verified")
  expect(checkEvidence({ kind: "issue", quote: "cap page sizes at 500" }, s, DEFAULTS).check.status).toBe("verified")
  expect(checkEvidence({ kind: "issue", quote: "cap page sizes at 500" }, src({}), DEFAULTS).check.status).toBe("unchecked")
  expect(checkEvidence({ kind: "ref", locator: "https://x", observation: "y" }, s, DEFAULTS).check.status).toBe("unchecked")
})
