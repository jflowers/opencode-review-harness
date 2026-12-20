import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The package root: skills/ sits next to src/. */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * Puts the package's skills/ on opencode's `skills.paths` (read at runtime,
 * not in the SDK's Config type yet), so the review-evidence skill loads
 * wherever the plugin does, with nothing to link into ~/.config/opencode.
 */
export function registerAssets(config: object, dir: string = PACKAGE_DIR): void {
  const cfg = config as { skills?: { paths?: string[] } }
  const skills = join(dir, "skills")
  if (!existsSync(skills)) return
  cfg.skills ??= {}
  cfg.skills.paths ??= []
  if (!cfg.skills.paths.includes(skills)) cfg.skills.paths.push(skills)
}
