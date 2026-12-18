import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const DEFAULT_PROMPT = "Continue where you left off."
const DEFAULT_BUFFER_MS = 4_000
const MAX_BUFFER_MS = 60_000
const MAX_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 15_000
const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true }

export function defaultStatePath() {
  if (process.env.OPENCODE_AUTO_RESUME_STATE) return process.env.OPENCODE_AUTO_RESUME_STATE
  return path.join(os.homedir(), ".opencode", "auto-resume-state.json")
}

export function parseResetAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (!Number.isFinite(numeric)) return null
      return numeric < 1_000_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric)
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function readStateFile(statePath) {
  try {
    const raw = fs.readFileSync(statePath, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || !parsed.schedules || typeof parsed.schedules !== "object") {
      return {}
    }
    return { ...parsed.schedules }
  } catch {
    return {}
  }
}

function writeStateFile(statePath, schedules) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({ version: 1, schedules }, null, 2)
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, payload, "utf8")
  fs.renameSync(tmpPath, statePath)
}

function normalizeDirectory(dir) {
  if (typeof dir !== "string") return undefined
  const trimmed = dir.trim()
  return trimmed ? path.resolve(trimmed) : undefined
}

export function createAutoResumeController(options) {
  const statePath = options.statePath ?? defaultStatePath()
  const locationDirectory = normalizeDirectory(options.locationDirectory)
  const now = options.now ?? (() => Date.now())
  const sendPrompt = options.sendPrompt
  const logError = options.logError ?? ((msg, err) => console.error(`[opencode-auto-resume] ${msg}`, err))

  const timers = new Map()
  const firing = new Set()
  let pollTimer = null
  let disposed = false

  function ownsSchedule(schedule) {
    if (!schedule) return false
    const targetDir = normalizeDirectory(schedule.directory)
    if (!targetDir || !locationDirectory) return true
    return targetDir === locationDirectory
  }

  function clearSessionTimer(sessionID) {
    const handle = timers.get(sessionID)
    if (handle !== undefined) {
      clearTimeout(handle)
      timers.delete(sessionID)
    }
  }

  function updatePollTimer() {
    if (disposed) return
    const hasOwned = timers.size > 0
    if (hasOwned && pollTimer === null) {
      pollTimer = setInterval(() => {
        if (disposed) return
        syncFromDisk()
      }, POLL_INTERVAL_MS)
      if (typeof pollTimer.unref === "function") pollTimer.unref()
    } else if (!hasOwned && pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  async function fireSchedule(sessionID) {
    if (disposed || firing.has(sessionID)) return
    clearSessionTimer(sessionID)

    const schedules = readStateFile(statePath)
    const schedule = schedules[sessionID]
    if (!schedule || !ownsSchedule(schedule)) {
      updatePollTimer()
      return
    }

    const fireAt = schedule.resetAt + schedule.bufferMs
    if (now() < fireAt) {
      scheduleTimer(schedule)
      return
    }

    firing.add(sessionID)
    delete schedules[sessionID]
    try {
      writeStateFile(statePath, schedules)
    } catch (err) {
      logError("failed to persist state before firing", err)
    }
    updatePollTimer()

    try {
      await sendPrompt({
        sessionID,
        text: schedule.prompt || DEFAULT_PROMPT,
        metadata: {
          autoResume: true,
          autoResumeResetAt: schedule.resetAt,
          autoResumeArmedAt: schedule.armedAt,
        },
      })
    } catch (err) {
      logError(`failed to auto-resume session ${sessionID}`, err)
    } finally {
      firing.delete(sessionID)
    }
  }

  function scheduleTimer(schedule) {
    if (disposed || !ownsSchedule(schedule)) return
    clearSessionTimer(schedule.sessionID)
    const fireAt = schedule.resetAt + schedule.bufferMs
    const remaining = Math.max(0, fireAt - now())
    const delay = Math.min(remaining, MAX_TIMEOUT_MS)
    const handle = setTimeout(() => {
      timers.delete(schedule.sessionID)
      if (disposed) return
      if (now() >= fireAt) {
        void fireSchedule(schedule.sessionID)
      } else {
        scheduleTimer(schedule)
      }
    }, delay)
    if (typeof handle.unref === "function") handle.unref()
    timers.set(schedule.sessionID, handle)
    updatePollTimer()
  }

  function syncFromDisk() {
    if (disposed) return {}
    const schedules = readStateFile(statePath)
    for (const sessionID of Array.from(timers.keys())) {
      if (!schedules[sessionID]) {
        clearSessionTimer(sessionID)
      }
    }
    for (const schedule of Object.values(schedules)) {
      if (!schedule || typeof schedule.sessionID !== "string") continue
      if (!ownsSchedule(schedule)) continue
      const fireAt = schedule.resetAt + schedule.bufferMs
      if (now() >= fireAt) {
        void fireSchedule(schedule.sessionID)
      } else if (!timers.has(schedule.sessionID)) {
        scheduleTimer(schedule)
      }
    }
    updatePollTimer()
    return schedules
  }

  function arm(input) {
    const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID) {
      return { ok: false, armed: false, error: "sessionID is required" }
    }
    const resetAt = parseResetAt(input?.resetAt)
    if (resetAt === null) {
      return { ok: false, armed: false, error: "resetAt must be a valid timestamp or ISO string" }
    }
    const rawBuffer = typeof input?.bufferMs === "number" && Number.isFinite(input.bufferMs)
      ? Math.round(input.bufferMs)
      : DEFAULT_BUFFER_MS
    const bufferMs = Math.max(0, Math.min(MAX_BUFFER_MS, rawBuffer))
    const prompt = typeof input?.prompt === "string" && input.prompt.trim()
      ? input.prompt.trim()
      : DEFAULT_PROMPT

    const schedule = {
      sessionID,
      resetAt,
      bufferMs,
      fireAt: resetAt + bufferMs,
      directory: normalizeDirectory(input?.directory) ?? locationDirectory ?? null,
      provider: typeof input?.provider === "string" && input.provider.trim() ? input.provider.trim() : null,
      model: typeof input?.model === "string" && input.model.trim() ? input.model.trim() : null,
      prompt,
      armedAt: now(),
    }

    const schedules = readStateFile(statePath)
    schedules[sessionID] = schedule
    writeStateFile(statePath, schedules)
    scheduleTimer(schedule)
    return { ok: true, armed: true, schedule, now: now() }
  }

  function cancel(input) {
    const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID) {
      return { ok: false, armed: false, cancelled: false, error: "sessionID is required" }
    }
    clearSessionTimer(sessionID)
    const schedules = readStateFile(statePath)
    const existed = Object.hasOwn(schedules, sessionID)
    if (existed) {
      delete schedules[sessionID]
      writeStateFile(statePath, schedules)
    }
    updatePollTimer()
    return { ok: true, armed: false, cancelled: existed, now: now() }
  }

  function status(input) {
    const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
    const schedules = syncFromDisk()
    const schedule = sessionID && Object.hasOwn(schedules, sessionID) ? schedules[sessionID] : null
    return { ok: true, armed: schedule !== null, schedule, now: now() }
  }

  function list() {
    const schedules = syncFromDisk()
    return { ok: true, schedules: Object.values(schedules), now: now() }
  }

  function onPrompt(input) {
    if (!input || typeof input.sessionID !== "string") return
    if (input.metadata && input.metadata.autoResume === true) return
    const schedules = readStateFile(statePath)
    if (!Object.hasOwn(schedules, input.sessionID)) return
    cancel({ sessionID: input.sessionID })
  }

  function dispose() {
    disposed = true
    for (const handle of timers.values()) {
      clearTimeout(handle)
    }
    timers.clear()
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  syncFromDisk()

  return { arm, cancel, status, list, onPrompt, syncFromDisk, dispose }
}

export default {
  id: "opencode-auto-resume",
  async setup(ctx) {
    const controller = createAutoResumeController({
      locationDirectory: ctx.location?.directory,
      sendPrompt: async ({ sessionID, text, metadata }) => {
        await ctx.session.prompt({ sessionID, text, metadata })
      },
    })

    const rpc = await ctx.rpc.register(
      {
        id: "auto-resume",
        methods: {
          arm: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          cancel: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          status: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          list: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
        },
        events: {},
      },
      {
        arm: async (input) => controller.arm(input),
        cancel: async (input) => controller.cancel(input),
        status: async (input) => controller.status(input),
        list: async () => controller.list(),
      },
    )

    const promptHook = await ctx.session.hook("prompt", (input) => {
      controller.onPrompt(input)
    })

    return async () => {
      controller.dispose()
      await promptHook.dispose()
      await rpc.dispose()
    }
  },
}
