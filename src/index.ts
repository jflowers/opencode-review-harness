import type { PluginModule } from "@opencode-ai/plugin"

/**
 * opencode-review-harness, before Phase 1 (SPEC.md §3.12).
 *
 * Nothing is implemented yet: the plugin registers no hooks and no tools,
 * so loading it changes nothing. It exists so the repository's CI, release
 * and dependency workflows run against a real package from the start.
 */
export const server = async (): Promise<Record<string, never>> => ({})

export default { id: "review-harness", server } satisfies PluginModule
