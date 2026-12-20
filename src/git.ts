import { existsSync, readFileSync, statSync } from "node:fs"
import { isAbsolute, join, normalize, relative, resolve } from "node:path"

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export function git(cwd: string, args: string[]): GitResult {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

/** Top level of the work tree containing `dir`, or null when it isn't in one. */
export function worktreeRoot(dir: string): string | null {
  const r = git(dir, ["rev-parse", "--show-toplevel"])
  return r.code === 0 ? r.stdout.trim() : null
}

/** True when `sha` names a commit in this repository's object store. */
export function commitExists(wt: string, sha: string): boolean {
  return git(wt, ["cat-file", "-e", `${sha}^{commit}`]).code === 0
}

/** Full sha for a commit-ish, or null. */
export function resolveCommit(wt: string, rev: string): string | null {
  const r = git(wt, ["rev-parse", "--verify", "-q", `${rev}^{commit}`])
  return r.code === 0 ? r.stdout.trim() : null
}

/**
 * A repo-relative, normalized path, or null when it escapes the work tree.
 * Accepts `a/` and `b/` diff prefixes and absolute paths inside the tree.
 */
export function repoPath(wt: string, p: string): string | null {
  let s = p.trim().replace(/^[ab]\//, "")
  if (isAbsolute(s)) s = relative(wt, s)
  s = normalize(s).replace(/\\/g, "/")
  if (s.startsWith("../") || s === ".." || isAbsolute(s) || s === "." || s === "") return null
  return s
}

export type FileRead = { ok: true; text: string } | { ok: false; reason: string }

/** A file's content at `sha` (never the work tree). */
export function readAtCommit(wt: string, sha: string, path: string, maxBytes: number): FileRead {
  const size = git(wt, ["cat-file", "-s", `${sha}:${path}`])
  if (size.code !== 0) return { ok: false, reason: `${path} does not exist at ${sha.slice(0, 12)}` }
  if (Number(size.stdout.trim()) > maxBytes) return { ok: false, reason: `${path} is larger than ${maxBytes} bytes` }
  const r = git(wt, ["cat-file", "-p", `${sha}:${path}`])
  return r.code === 0 ? { ok: true, text: r.stdout } : { ok: false, reason: `could not read ${path} at ${sha.slice(0, 12)}` }
}

/** A file's content in the work tree, for reviews of uncommitted changes. */
export function readInWorktree(wt: string, path: string, maxBytes: number): FileRead {
  const abs = resolve(join(wt, path))
  if (!abs.startsWith(resolve(wt) + "/")) return { ok: false, reason: `${path} is outside the work tree` }
  if (!existsSync(abs)) return { ok: false, reason: `${path} does not exist in the work tree` }
  const st = statSync(abs)
  if (!st.isFile()) return { ok: false, reason: `${path} is not a file` }
  if (st.size > maxBytes) return { ok: false, reason: `${path} is larger than ${maxBytes} bytes` }
  return { ok: true, text: readFileSync(abs, "utf8") }
}

/** The diff a review is about: base..head, or base..work tree when uncommitted. */
export function diffText(wt: string, base: string, head: string, uncommitted: boolean): string {
  const args = uncommitted ? ["diff", "--no-color", "--no-ext-diff", "-M", base] : ["diff", "--no-color", "--no-ext-diff", "-M", base, head]
  const r = git(wt, args)
  if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`)
  return r.stdout
}
