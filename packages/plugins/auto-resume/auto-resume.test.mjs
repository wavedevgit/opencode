import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, test } from "node:test"
import { createAutoResumeController, parseResetAt, takeOver } from "./opencode-auto-resume.ts"

function makeTempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-auto-resume-test-"))
  return {
    dir,
    statePath: path.join(dir, "auto-resume-state.json"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

describe("opencode-auto-resume plugin", () => {
  test("parseResetAt handles ms, seconds, numeric strings, and ISO timestamps", () => {
    assert.equal(parseResetAt(1_700_000_000_000), 1_700_000_000_000)
    assert.equal(parseResetAt(1_700_000_000), 1_700_000_000_000)
    assert.equal(parseResetAt("1700000000"), 1_700_000_000_000)
    assert.equal(parseResetAt("2026-12-18T18:00:00.000Z"), Date.parse("2026-12-18T18:00:00.000Z"))
    assert.equal(parseResetAt("invalid"), null)
    assert.equal(parseResetAt(""), null)
  })

  test("arm, status, list, persist across restarts, and cancel", () => {
    const tmp = makeTempState()
    try {
      const sent = []
      const future = Date.now() + 300_000
      const c1 = createAutoResumeController({
        statePath: tmp.statePath,
        locationDirectory: "/tmp/project-a",
        sendPrompt: async (p) => {
          sent.push(p)
        },
      })

      const armed = c1.arm({
        sessionID: "ses_123",
        resetAt: future,
        provider: "anthropic",
        model: "claude-sonnet-4-5",
      })
      assert.equal(armed.ok, true)
      assert.equal(armed.armed, true)
      assert.equal(armed.schedule?.resetAt, future)
      assert.equal(armed.schedule?.bufferMs, 4000)

      assert.equal(c1.status({ sessionID: "ses_123" }).armed, true)
      assert.equal(c1.list().schedules.length, 1)
      c1.dispose()

      // Simulate server restart: new controller loads persisted state from disk.
      const c2 = createAutoResumeController({
        statePath: tmp.statePath,
        locationDirectory: "/tmp/project-a",
        sendPrompt: async (p) => {
          sent.push(p)
        },
      })
      assert.equal(c2.status({ sessionID: "ses_123" }).armed, true)
      assert.equal(c2.status({ sessionID: "ses_123" }).schedule?.provider, "anthropic")

      const cancelled = c2.cancel({ sessionID: "ses_123" })
      assert.equal(cancelled.ok, true)
      assert.equal(cancelled.cancelled, true)
      assert.equal(c2.status({ sessionID: "ses_123" }).armed, false)
      assert.equal(sent.length, 0)
      c2.dispose()
    } finally {
      tmp.cleanup()
    }
  })

  test("fires prompt after resetAt + bufferMs and clears persisted schedule", async () => {
    const tmp = makeTempState()
    try {
      const sent = []
      const c = createAutoResumeController({
        statePath: tmp.statePath,
        locationDirectory: "/tmp/project-b",
        sendPrompt: async (p) => {
          sent.push(p)
        },
      })

      c.arm({
        sessionID: "ses_fire",
        resetAt: Date.now() + 20,
        bufferMs: 20,
        prompt: "Keep going!",
      })

      await new Promise((r) => setTimeout(r, 120))

      assert.equal(sent.length, 1)
      assert.equal(sent[0].sessionID, "ses_fire")
      assert.equal(sent[0].text, "Keep going!")
      assert.equal(sent[0].metadata?.autoResume, true)
      assert.equal(c.status({ sessionID: "ses_fire" }).armed, false)
      c.dispose()
    } finally {
      tmp.cleanup()
    }
  })

  test("manual user prompt cancels armed schedule, while auto-resume prompt does not", () => {
    const tmp = makeTempState()
    try {
      const c = createAutoResumeController({
        statePath: tmp.statePath,
        sendPrompt: async () => {},
      })

      c.arm({ sessionID: "ses_manual", resetAt: Date.now() + 60_000 })
      c.onPrompt({ sessionID: "ses_manual", metadata: { autoResume: true } })
      assert.equal(c.status({ sessionID: "ses_manual" }).armed, true)

      c.onPrompt({ sessionID: "ses_manual", metadata: {} })
      assert.equal(c.status({ sessionID: "ses_manual" }).armed, false)
      c.dispose()
    } finally {
      tmp.cleanup()
    }
  })

  test("an unloaded project still fires its schedule", async () => {
    const tmp = makeTempState()
    try {
      const sent = []
      const c = createAutoResumeController({ statePath: tmp.statePath, sendPrompt: async (p) => sent.push(p) })
      c.arm({ sessionID: "ses_unloaded", resetAt: Date.now() + 40, bufferMs: 0 })
      c.unload()
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(sent.length, 1)
    } finally {
      takeOver()
      tmp.cleanup()
    }
  })

  test("a project loaded later takes over, and only one of several fires", async () => {
    const tmp = makeTempState()
    try {
      const sent = []
      const make = (name, locationDirectory) =>
        createAutoResumeController({ statePath: tmp.statePath, locationDirectory, sendPrompt: async () => sent.push(name) })
      const old = make("old", "/tmp/a")
      old.arm({ sessionID: "ses_shared", resetAt: Date.now() + 60, bufferMs: 0 })
      old.unload()
      takeOver()
      const b = make("b", "/tmp/b")
      const c = make("c", "/tmp/c")
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(sent.length, 1)
      assert.notEqual(sent[0], "old")
      assert.deepEqual(fs.readdirSync(tmp.dir), ["auto-resume-state.json"])
      b.dispose()
      c.dispose()
    } finally {
      tmp.cleanup()
    }
  })

  test("a failed prompt is kept for another try", async () => {
    const tmp = makeTempState()
    try {
      const c = createAutoResumeController({
        statePath: tmp.statePath,
        logError: () => {},
        sendPrompt: async () => {
          throw new Error("offline")
        },
      })
      c.arm({ sessionID: "ses_retry", resetAt: Date.now() + 10, bufferMs: 0 })
      await new Promise((r) => setTimeout(r, 100))
      const { armed, schedule } = c.status({ sessionID: "ses_retry" })
      assert.equal(armed, true)
      assert.equal(schedule.failures, 1)
      c.dispose()
    } finally {
      tmp.cleanup()
    }
  })
})
