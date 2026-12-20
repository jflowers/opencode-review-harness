/**
 * Unified-diff parsing for hunk membership (SPEC §3.4) and `diff` evidence.
 * Only what the harness needs: per file (new-side path), the added line
 * numbers on the new side, and the added and removed line texts.
 */

export interface FileDiff {
  path: string
  oldPath: string | null
  /** New-side line numbers of added lines. */
  added: Set<number>
  addedText: string[]
  removedText: string[]
  deleted: boolean
}

export type DiffIndex = Map<string, FileDiff>

function stripPrefix(p: string): string | null {
  const s = p.trim()
  if (s === "/dev/null") return null
  return s.replace(/^"(.*)"$/, "$1").replace(/^[ab]\//, "")
}

export function parseDiff(text: string): DiffIndex {
  const files: DiffIndex = new Map()
  let cur: FileDiff | null = null
  let newLine = 0
  let inHunk = false
  let oldPath: string | null = null

  const start = () => {
    cur = { path: "", oldPath: null, added: new Set(), addedText: [], removedText: [], deleted: false }
    inHunk = false
    oldPath = null
  }

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      start()
      // Fallback path from the header, for diffs with no ---/+++ (pure renames, binary).
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
      if (m && cur) {
        ;(cur as FileDiff).path = m[2]!
        files.set(m[2]!, cur)
      }
      continue
    }
    if (!cur) continue
    const c: FileDiff = cur
    if (!inHunk && line.startsWith("--- ")) {
      oldPath = stripPrefix(line.slice(4))
      continue
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const p = stripPrefix(line.slice(4))
      for (const [k, v] of files) if (v === c) files.delete(k)
      if (p === null) {
        c.deleted = true
        c.path = oldPath ?? c.path
      } else {
        c.path = p
      }
      c.oldPath = oldPath
      files.set(c.path, c)
      continue
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (h) {
      inHunk = true
      newLine = Number(h[1])
      continue
    }
    if (!inHunk) continue
    if (line.startsWith("+")) {
      c.added.add(newLine)
      c.addedText.push(line.slice(1))
      newLine++
    } else if (line.startsWith("-")) {
      c.removedText.push(line.slice(1))
    } else if (line.startsWith(" ")) {
      newLine++
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file"
    } else if (line === "") {
      // Trailing blank at the end of the text, or a context line whose space was stripped.
      newLine++
    }
  }
  return files
}

/** True when any new-side line in [a, b] was added by the diff. */
export function touchesAdded(fd: FileDiff | undefined, a: number, b: number): boolean {
  if (!fd) return false
  for (let n = a; n <= b; n++) if (fd.added.has(n)) return true
  return false
}
