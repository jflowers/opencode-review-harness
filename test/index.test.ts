import { describe, expect, test } from "bun:test"
import plugin from "../src/index"

describe("plugin before Phase 1", () => {
  test("has the review-harness id", () => {
    expect(plugin.id).toBe("review-harness")
  })

  test("registers no hooks", async () => {
    expect(await plugin.server()).toEqual({})
  })
})
