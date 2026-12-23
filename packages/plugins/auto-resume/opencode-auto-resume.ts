import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"

type Schedule = {
  sessionID: string
  resetAt: number
  bufferMs: number
  fireAt: number
  directory: string | null
  provider: string | null
  model: string | null
  prompt: string
  armedAt: number
  failures?: number
}
type Prompt = {
  sessionID: string
  text: string
  metadata: { autoResume: true; autoResumeResetAt: number; autoResumeArmedAt: number }
}
type ControllerOptions = {
  statePath?: string
  locationDirectory?: string
  now?: () => number
  sendPrompt: (input: Prompt) => Promise<unknown>
  logError?: (message: string, error: unknown) => void
}
type ResumeInput = Record<string, unknown>

const DEFAULT_PROMPT = "Continue where you left off."
const DEFAULT_BUFFER_MS = 4_000
const MAX_BUFFER_MS = 60_000
const MAX_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 15_000
const RETRY_DELAY_MS = 30_000
const MAX_FAILURES = 5
const STALE_CLAIM_MS = 60_000
const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const

export function defaultStatePath() {
  if (process.env.OPENCODE_AUTO_RESUME_STATE) return process.env.OPENCODE_AUTO_RESUME_STATE
  return path.join(os.homedir(), ".opencode", "auto-resume-state.json")
}

export function parseResetAt(value: unknown) {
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

function readStateFile(statePath: string): Record<string, Schedule> {
  try {
    const raw = fs.readFileSync(statePath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || !("schedules" in parsed) || !parsed.schedules || typeof parsed.schedules !== "object") {
      return {}
    }
    return Object.fromEntries(Object.entries(parsed.schedules).filter((entry): entry is [string, Schedule] => {
      const value: unknown = entry[1]
      if (!value || typeof value !== "object") return false
      return "sessionID" in value && typeof value.sessionID === "string"
        && "resetAt" in value && typeof value.resetAt === "number"
        && "bufferMs" in value && typeof value.bufferMs === "number"
        && "fireAt" in value && typeof value.fireAt === "number"
        && "directory" in value && (value.directory === null || typeof value.directory === "string")
        && "provider" in value && (value.provider === null || typeof value.provider === "string")
        && "model" in value && (value.model === null || typeof value.model === "string")
        && "prompt" in value && typeof value.prompt === "string"
        && "armedAt" in value && typeof value.armedAt === "number"
    }))
  } catch {
    return {}
  }
}

function writeStateFile(statePath: string, schedules: Record<string, Schedule>) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({ version: 1, schedules }, null, 2)
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, payload, "utf8")
  fs.renameSync(tmpPath, statePath)
}

function normalizeDirectory(dir: unknown) {
  if (typeof dir !== "string") return undefined
  const trimmed = dir.trim()
  return trimmed ? path.resolve(trimmed) : undefined
}

/**
 * Takes the right to fire a schedule. Every loaded project watches every schedule, and a second OpenCode server may
 * share the file, so whoever creates the claim fires and the rest find the schedule gone.
 */
function claim(statePath: string, sessionID: string) {
  const file = `${statePath}.${encodeURIComponent(sessionID)}.claim`
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > STALE_CLAIM_MS) fs.rmSync(file, { force: true })
  } catch {
    // No earlier claim.
  }
  try {
    fs.closeSync(fs.openSync(file, "wx"))
  } catch {
    return undefined
  }
  return () => fs.rmSync(file, { force: true })
}

export function createAutoResumeController(options: ControllerOptions) {
  const statePath = options.statePath ?? defaultStatePath()
  const locationDirectory = normalizeDirectory(options.locationDirectory)
  const now = options.now ?? (() => Date.now())
  const sendPrompt = options.sendPrompt
  const logError = options.logError ?? ((msg, err) => console.error(`[opencode-auto-resume] ${msg}`, err))

  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const firing = new Set<string>()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false

  function clearSessionTimer(sessionID: string) {
    const handle = timers.get(sessionID)
    if (handle !== undefined) {
      clearTimeout(handle)
      timers.delete(sessionID)
    }
  }

  function updatePollTimer() {
    if (disposed) return
    const pending = timers.size > 0
    if (pending && pollTimer === null) {
      pollTimer = setInterval(() => {
        if (disposed) return
        syncFromDisk()
      }, POLL_INTERVAL_MS)
      if (typeof pollTimer.unref === "function") pollTimer.unref()
    } else if (!pending && pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  async function fireSchedule(sessionID: string) {
    if (disposed || firing.has(sessionID)) return
    clearSessionTimer(sessionID)

    const release = claim(statePath, sessionID)
    if (!release) {
      updatePollTimer()
      return
    }
    const schedules = readStateFile(statePath)
    const schedule = schedules[sessionID]
    if (!schedule || now() < schedule.fireAt) {
      release()
      if (schedule) scheduleTimer(schedule)
      updatePollTimer()
      return
    }

    firing.add(sessionID)
    delete schedules[sessionID]
    try {
      writeStateFile(statePath, schedules)
    } catch (err) {
      logError("failed to persist state before firing", err)
    }
    release()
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
      retry(schedule)
    } finally {
      firing.delete(sessionID)
    }
  }

  /** Puts a schedule whose prompt failed back, unless the chat was scheduled again meanwhile. */
  function retry(schedule: Schedule) {
    const failures = (schedule.failures ?? 0) + 1
    const schedules = readStateFile(statePath)
    if (failures > MAX_FAILURES || Object.hasOwn(schedules, schedule.sessionID)) return
    const next = { ...schedule, failures, fireAt: now() + RETRY_DELAY_MS }
    schedules[schedule.sessionID] = next
    writeStateFile(statePath, schedules)
    scheduleTimer(next)
  }

  function scheduleTimer(schedule: Schedule) {
    if (disposed) return
    clearSessionTimer(schedule.sessionID)
    const fireAt = schedule.fireAt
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

  function syncFromDisk(): Record<string, Schedule> {
    if (disposed) return {}
    const schedules = readStateFile(statePath)
    for (const sessionID of Array.from(timers.keys())) {
      if (!schedules[sessionID]) {
        clearSessionTimer(sessionID)
      }
    }
    for (const schedule of Object.values(schedules)) {
      if (!schedule || typeof schedule.sessionID !== "string") continue
      if (now() >= schedule.fireAt) {
        void fireSchedule(schedule.sessionID)
      } else if (!timers.has(schedule.sessionID)) {
        scheduleTimer(schedule)
      }
    }
    updatePollTimer()
    return schedules
  }

  function arm(input: ResumeInput) {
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

  function cancel(input: ResumeInput) {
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

  function status(input: ResumeInput) {
    const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
    const schedules = syncFromDisk()
    const schedule = sessionID && Object.hasOwn(schedules, sessionID) ? schedules[sessionID] : null
    return { ok: true, armed: schedule !== null, schedule, now: now() }
  }

  function list() {
    const schedules = syncFromDisk()
    return { ok: true, schedules: Object.values(schedules), now: now() }
  }

  function onPrompt(input: { sessionID?: unknown; metadata?: Record<string, unknown> }) {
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

  /**
   * OpenCode unloads a project after an hour without activity, long before most limits reset. While schedules wait, the
   * timers of an unloaded project keep running, until a project that loads later takes over (`takeOver`).
   */
  function unload() {
    if (timers.size === 0) return dispose()
    waiting().add(dispose)
  }

  syncFromDisk()

  return { arm, cancel, status, list, onPrompt, syncFromDisk, dispose, unload }
}

/** Stops the timers that unloaded projects left running. Shared by every copy of this module in the server process. */
function waiting(): Set<() => void> {
  const key = Symbol.for("opencode-auto-resume.waiting")
  const shared = globalThis as { [key: symbol]: Set<() => void> | undefined }
  return (shared[key] ??= new Set())
}

export function takeOver() {
  const previous = waiting()
  previous.forEach((dispose) => dispose())
  previous.clear()
}

export default {
  id: "opencode-auto-resume",
  async setup(ctx) {
    takeOver()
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
        arm: async (input) => controller.arm(input as ResumeInput),
        cancel: async (input) => controller.cancel(input as ResumeInput),
        status: async (input) => controller.status(input as ResumeInput),
        list: async () => controller.list(),
      },
    )

    const promptHook = await ctx.session.hook("prompt", (input) => {
      controller.onPrompt(input)
    })

    return async () => {
      controller.unload()
      await promptHook.dispose()
      await rpc.dispose()
    }
  },
} satisfies Plugin.Plugin
