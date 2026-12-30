// OpenCode External ACP Harnesses Plugin (v2)
// No dependencies beyond the `effect` OpenCode provides; bridges unmodified external ACP CLI harnesses
// (Claude Code, Antigravity (AGY), Cursor CLI, AWS Kiro CLI, JetBrains Junie)
// over stdio JSON-RPC 2.0 with warm process pooling, 16ms coalesced delta streaming,
// 32KB stdout ring buffer, deferred diffs, and an ephemeral loopback MCP tool proxy.

import crypto from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process"
import type { IncomingMessage, Server } from "node:http"
import type { Model, Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3GenerateResult, LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage, LanguageModelV3FinishReason } from "@ai-sdk/provider"

type ToolPolicy = { desktopAttached?: boolean; browserMode?: string; optInTools?: string[] }
type ToolDefinition = { name: string; description?: string; inputSchema?: Record<string, unknown> }
/** The turn a tool call belongs to: whose session it acts on, and what interrupts it. */
type ToolTurn = { sessionID?: string; signal?: AbortSignal }
type InvokeTool = (name: string, args: Record<string, unknown>, turn: ToolTurn) => Promise<unknown>
type ListTools = () => Promise<ToolDefinition[]>
type HostToolContext = Parameters<HostTool["execute"]>[1]
type HostToolResult = Awaited<ReturnType<HostTool["execute"]>>
type HostTool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]
type ProxyOptions = ToolPolicy & {
  token?: string
  toolCatalog?: ToolDefinition[]
  invokeTool?: InvokeTool
  /** Reads the catalog anew each time the agent asks for it. */
  listTools?: ListTools
  onSessionMove?: (directory: string) => void
}
type SessionOp = {
  op: string
  text?: unknown
  externalId?: unknown
  name?: unknown
  title?: unknown
  kind?: unknown
  input?: unknown
  delta?: unknown
  output?: unknown
  patch?: unknown
  oldText?: unknown
  newText?: unknown
  filePath?: unknown
  error?: unknown
  entries?: unknown[]
  stopReason?: unknown
}
type SessionPart = {
  id: string
  type: "text" | "reasoning" | "tool" | "patch" | "plan"
  status?: "streaming" | "running" | "completed" | "error"
  text?: string
  externalId?: string
  tool?: unknown
  title?: unknown
  kind?: unknown
  input?: unknown
  stdout?: string
  stdoutTruncated?: boolean
  output?: unknown
  error?: unknown
  diff?: string
  filePath?: unknown
  sourceToolPartID?: string
  entries?: unknown[]
}
type SessionEvent = { type: string; sessionID: string; messageID?: string; [key: string]: unknown }
type TransformerOptions = {
  sessionID?: string
  messageID?: string
  coalesceMs?: number
  coldFlushMs?: number
  onEvent?: (event: SessionEvent) => void
  onColdFlush?: (parts: SessionPart[]) => void
}
type Spawn = (command: string, args: string[], options: SpawnOptionsWithoutStdio & { stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams
type ProcessOptions = {
  harnessId: string
  workspaceDir: string
  command: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  spawnImpl?: Spawn
  rpcTimeoutMs?: number
}
type AgentCommand = { name: string; description: string }
type ModelSpec = { id: string; name: string; context?: number }
type LaunchSpec = { command: string; args: string[] }
/** One plan limit an agent reports; `percent` is how much of it is used. */
export type AgentUsageWindow = { label: string; percent: number; limited: boolean; resetsAtMs: number | null }
export type AgentCredits = { remaining: number | null; used: number | null; limit: number | null; unit: string }
export type AgentReport = { windows: AgentUsageWindow[]; credits: AgentCredits | null; plan?: string }
type AgentUsageStatus = { kind: "ready" } | { kind: "unsupported"; reason: string } | { kind: "error"; message: string }
export type AgentUsage = AgentReport & { id: string; name: string; subscription: string; status: AgentUsageStatus; fetchedAtMs: number }
type CommandResult = { code: number | null; stdout: string; stderr: string }
type HarnessSpec = LaunchSpec & { id: string; name: string; subscription: string; login: string; fallbacks?: LaunchSpec[]; models?: ModelSpec[] }
type HarnessOptions = {
  spawnImpl?: Spawn
  resolveBin?: typeof resolveExecutableOnPath
  idleTimeoutMs?: number
  rpcTimeoutMs?: number
  commandOverride?: LaunchSpec
  harnessOptions?: Record<string, HarnessOptions>
}
type HarnessConfig = { enabled: Record<string, boolean>; browserMode: "core" | "all"; optInTools: string[]; autoApprove: boolean }
type AgentPermissionRequest = {
  sessionID: string
  harnessId: string
  harnessName: string
  action: string
  resources: string[]
  metadata: Record<string, unknown>
}
type AskPermission = (request: AgentPermissionRequest, signal?: AbortSignal) => Promise<void>
type ControllerOptions = HarnessOptions & {
  configPath?: string
  defaultWorkspaceDir?: string
  env?: NodeJS.ProcessEnv
  harnesses?: BaseAcpHarness[]
  invokeTool?: InvokeTool
  /** The OpenCode tools that exist right now; the proxy offers nothing else. */
  listTools?: ListTools
  /** Resolves only when the user approves; without it, every agent permission request is rejected. */
  askPermission?: AskPermission
  coalesceMs?: number
  onEvent?: (event: SessionEvent) => void
  now?: () => number
  usageCache?: Map<string, AgentUsage>
}
type RunState = {
  runId: string
  sessionID: string
  harnessId: string
  modelId: string
  workspaceDir: string
  status: "running" | "completed" | "error"
  events: SessionEvent[]
  cursor: number
  error: string | null
  conn: AcpProcessConnection
  proxy: LoopbackMcpProxy
  transformer: RealtimeSessionTransformer | null
}
type TrackedTool = { toolName: string; input: Record<string, unknown>; isBackground: boolean; settled: boolean }

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function field(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => object(current)[key], value)
}

export const VERSION = "2.0.0"
export const PROXY_SERVER_PREFIX = "opencode_acp_proxy_"
export const MAX_STDOUT_RING_BYTES = 32 * 1024
export const DELTA_COALESCE_MS = 16
export const COLD_FLUSH_MS = 750
const DELETE_TIMEOUT_MS = 10_000
/** How long a plugin instance without the deleted chat's process leaves the cleanup to one that has it. */
const DELETE_GRACE_MS = 1_500
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_RPC_TIMEOUT_MS = 60 * 1000

const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const

/**
 * Defense-in-depth denylist: core local coding tools are strictly owned by the external harness
 * and must NEVER be exposed back through the OpenCode loopback MCP proxy.
 */
export const DENY_CORE = new Set([
  "read",
  "glob",
  "grep",
  "edit",
  "write",
  "patch",
  "shell",
  "webfetch",
  "websearch",
  "execute",
  "search",
  "skill",
  "question",
])

/** The OpenCode tools agents are offered: to start subagents and choose their models, and to organise the desktop's sessions and worktrees. */
export const DEFAULT_ALLOWED_TOOLS = new Set([
  "opencode_session_rename",
  "opencode_session_move",
  "worktree_create",
  "worktree_list",
  "worktree_remove",
  "subagent",
  "opencode_models",
])

/** Core browser tool subset when browserMode === "core" (avoids schema bloat). */
export const CORE_BROWSER_TOOLS = new Set([
  "browser.tabs.list",
  "browser.tabs.open",
  "browser.navigate",
  "browser.snapshot",
  "browser.click",
  "browser.fill",
  "browser.screenshot",
])

export const EXTERNAL_HARNESS_IDS = ["claude-code", "agy", "cursor", "kiro", "junie"]

export function normalizeBrowserToolName(name: unknown) {
  return String(name ?? "").replace(/\./g, "__")
}

export function denormalizeBrowserToolName(name: unknown) {
  const s = String(name ?? "")
  if (s.startsWith("browser__")) {
    return s.replace(/__/g, ".")
  }
  return s
}

/**
 * Defense-in-depth tool policy check.
 * A tool is exposed ONLY if:
 * 1. It is NOT in DENY_CORE (neither raw nor lowercased).
 * 2. It does NOT start with the proxy's own prefix (prevents recursion).
 * 3. It explicitly matches the allowlist (core session/worktree/subagent, allowed browser.* mode, or opt-in config).
 */
export function isToolAllowed(rawToolName: unknown, options: ToolPolicy = {}) {
  const name = typeof rawToolName === "string" ? rawToolName.trim() : ""
  if (!name) return false
  const lower = name.toLowerCase()
  const canonical = denormalizeBrowserToolName(name)
  const canonicalLower = canonical.toLowerCase()

  if (DENY_CORE.has(lower) || DENY_CORE.has(canonicalLower)) {
    return false
  }
  if (lower.startsWith(PROXY_SERVER_PREFIX) || canonicalLower.startsWith(PROXY_SERVER_PREFIX)) {
    return false
  }
  if (DEFAULT_ALLOWED_TOOLS.has(name) || DEFAULT_ALLOWED_TOOLS.has(canonical)) {
    return true
  }

  const desktopAttached = options.desktopAttached !== false
  const browserMode = options.browserMode === "all" ? "all" : "core"
  if (desktopAttached && canonical.startsWith("browser.")) {
    if (browserMode === "all") return true
    return CORE_BROWSER_TOOLS.has(canonical)
  }

  const optInTools = Array.isArray(options.optInTools) ? options.optInTools : []
  for (const pattern of optInTools) {
    if (typeof pattern !== "string" || !pattern.trim()) continue
    const trimmed = pattern.trim()
    if (trimmed === name || trimmed === canonical) return true
    if (trimmed.endsWith("_*") && name.startsWith(trimmed.slice(0, -1))) {
      return true
    }
  }

  return false
}

/**
 * Fixed-capacity 32KB ring buffer for streaming tool stdout.
 * Keeps the most recent bytes in O(1) memory and tracks whether earlier output was truncated.
 */
export class RingBuffer32K {
  maxBytes: number
  chunks: Buffer[]
  totalBytes: number
  truncated: boolean
  constructor(maxBytes = MAX_STDOUT_RING_BYTES) {
    this.maxBytes = Math.max(1, maxBytes)
    this.chunks = []
    this.totalBytes = 0
    this.truncated = false
  }

  append(text: unknown) {
    const str = typeof text === "string" ? text : String(text ?? "")
    if (!str) return
    const buf = Buffer.from(str, "utf8")
    if (buf.length >= this.maxBytes) {
      this.chunks = [buf.subarray(buf.length - this.maxBytes)]
      this.totalBytes = this.maxBytes
      this.truncated = true
      return
    }
    this.chunks.push(buf)
    this.totalBytes += buf.length
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes
      const head = this.chunks[0]
      if (head.length <= overflow) {
        this.chunks.shift()
        this.totalBytes -= head.length
      } else {
        this.chunks[0] = head.subarray(overflow)
        this.totalBytes -= overflow
      }
      this.truncated = true
    }
  }

  toString() {
    if (this.chunks.length === 0) return ""
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8")
  }

  get byteLength() {
    return this.totalBytes
  }
}

/**
 * Lightweight unified diff generator invoked ONLY when a tool call transitions to `completed`.
 */
export function computeUnifiedDiff(filePath: unknown, oldText: unknown, newText: unknown) {
  const before = typeof oldText === "string" ? oldText : ""
  const after = typeof newText === "string" ? newText : ""
  if (before === after) return ""
  const label = filePath || "file"
  const oldLines = before.length ? before.split("\n") : []
  const newLines = after.length ? after.split("\n") : []
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix)
  const added = newLines.slice(prefix, newLines.length - suffix)
  const header = [
    `--- a/${label}`,
    `+++ b/${label}`,
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
  ]
  const body = [...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)]
  return [...header, ...body].join("\n")
}

/**
 * RealtimeSessionTransformer:
 * - Part FSM + externalIdMap
 * - O(1) in-memory Map of parts
 * - 16ms coalesced `message.part.delta` events
 * - 32KB ring buffer for streaming tool stdout
 * - Deferred unified diff computation on `tool_complete`
 * - Unified hot + cold `SessionOp[]` reducer with dirty-part write-behind tracking
 */
export class RealtimeSessionTransformer {
  sessionID: string
  messageID: string
  coalesceMs: number
  coldFlushMs: number
  onEvent: (event: SessionEvent) => void
  onColdFlush: ((parts: SessionPart[]) => void) | null
  parts: Map<string, SessionPart>
  partOrder: string[]
  externalIdMap: Map<string, string>
  stdoutRings: Map<string, RingBuffer32K>
  dirtyParts: Set<string>
  activeTextPartID: string | null
  activeReasoningPartID: string | null
  partCounter: number
  pendingDeltas: Map<string, { partID: string; field: string; delta: string }>
  deltaTimer: ReturnType<typeof setTimeout> | null
  coldTimer: ReturnType<typeof setTimeout> | null

  constructor(options: TransformerOptions = {}) {
    this.sessionID = options.sessionID || `acp_sess_${crypto.randomBytes(6).toString("hex")}`
    this.messageID = options.messageID || `acp_msg_${crypto.randomBytes(6).toString("hex")}`
    this.coalesceMs = typeof options.coalesceMs === "number" ? options.coalesceMs : DELTA_COALESCE_MS
    this.coldFlushMs = typeof options.coldFlushMs === "number" ? options.coldFlushMs : COLD_FLUSH_MS
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : () => {}
    this.onColdFlush = typeof options.onColdFlush === "function" ? options.onColdFlush : null

    this.parts = new Map()
    this.partOrder = []
    this.externalIdMap = new Map()
    this.stdoutRings = new Map()
    this.dirtyParts = new Set()

    this.activeTextPartID = null
    this.activeReasoningPartID = null
    this.partCounter = 0

    // Pending coalesced deltas keyed by `${partID}::${field}`
    this.pendingDeltas = new Map()
    this.deltaTimer = null
    this.coldTimer = null
  }

  nextPartID(prefix: string) {
    this.partCounter += 1
    return `${this.messageID}_${prefix}_${this.partCounter}`
  }

  emitEvent(type: string, payload: Record<string, unknown>) {
    this.onEvent({ type, sessionID: this.sessionID, messageID: this.messageID, ...payload })
  }

  createPart(part: SessionPart) {
    this.parts.set(part.id, part)
    this.partOrder.push(part.id)
    this.dirtyParts.add(part.id)
    this.emitEvent("message.part.updated", { part: this.clonePart(part) })
    this.scheduleColdFlush()
    return part
  }

  clonePart(part: SessionPart) {
    return { ...part }
  }

  queueDelta(partID: string, field: string, delta: string) {
    if (!delta) return
    const key = `${partID}::${field}`
    const prev = this.pendingDeltas.get(key)
    if (prev) {
      prev.delta += delta
    } else {
      this.pendingDeltas.set(key, { partID, field, delta })
    }
    this.dirtyParts.add(partID)
    if (this.coalesceMs <= 0) {
      this.flushDeltas()
      return
    }
    if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        this.deltaTimer = null
        this.flushDeltas()
      }, this.coalesceMs)
      if (typeof this.deltaTimer.unref === "function") this.deltaTimer.unref()
    }
    this.scheduleColdFlush()
  }

  flushDeltas() {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer)
      this.deltaTimer = null
    }
    if (this.pendingDeltas.size === 0) return
    const entries = [...this.pendingDeltas.values()]
    this.pendingDeltas.clear()
    for (const item of entries) {
      this.emitEvent("message.part.delta", {
        partID: item.partID,
        field: item.field,
        delta: item.delta,
      })
    }
  }

  scheduleColdFlush() {
    if (!this.onColdFlush || this.coldTimer || this.coldFlushMs <= 0) return
    this.coldTimer = setTimeout(() => {
      this.coldTimer = null
      this.flushCold()
    }, this.coldFlushMs)
    if (typeof this.coldTimer.unref === "function") this.coldTimer.unref()
  }

  flushCold() {
    if (this.coldTimer) {
      clearTimeout(this.coldTimer)
      this.coldTimer = null
    }
    if (!this.onColdFlush || this.dirtyParts.size === 0) return
    const dirty: SessionPart[] = []
    for (const id of this.dirtyParts) {
      const p = this.parts.get(id)
      if (p) dirty.push(this.clonePart(p))
    }
    this.dirtyParts.clear()
    if (dirty.length > 0) {
      this.onColdFlush(dirty)
    }
  }

  applyOps(ops: SessionOp[]) {
    if (!Array.isArray(ops)) return
    for (const op of ops) {
      this.applyOp(op)
    }
  }

  applyOp(op: SessionOp) {
    if (!op || typeof op !== "object") return
    switch (op.op) {
      case "text_delta": {
        const text = typeof op.text === "string" ? op.text : ""
        if (!text) return
        this.activeReasoningPartID = null
        let partID = this.activeTextPartID
        if (!partID) {
          partID = this.nextPartID("text")
          this.activeTextPartID = partID
          this.createPart({
            id: partID,
            type: "text",
            text: "",
            status: "streaming",
          })
        }
        const part = this.parts.get(partID)!
        part.text! += text
        this.queueDelta(partID, "text", text)
        return
      }

      case "reasoning_delta": {
        const text = typeof op.text === "string" ? op.text : ""
        if (!text) return
        this.activeTextPartID = null
        let partID = this.activeReasoningPartID
        if (!partID) {
          partID = this.nextPartID("reasoning")
          this.activeReasoningPartID = partID
          this.createPart({
            id: partID,
            type: "reasoning",
            text: "",
            status: "streaming",
          })
        }
        const part = this.parts.get(partID)!
        part.text! += text
        this.queueDelta(partID, "text", text)
        return
      }

      case "tool_start": {
        this.flushDeltas()
        this.activeTextPartID = null
        this.activeReasoningPartID = null
        const extId = String(op.externalId || this.nextPartID("ext"))
        let partID = this.externalIdMap.get(extId)
        if (!partID) {
          partID = this.nextPartID("tool")
          this.externalIdMap.set(extId, partID)
          this.stdoutRings.set(partID, new RingBuffer32K(MAX_STDOUT_RING_BYTES))
          this.createPart({
            id: partID,
            type: "tool",
            externalId: extId,
            tool: op.name || op.title || "tool",
            title: op.title || op.name || "tool",
            kind: op.kind || "other",
            input: op.input ?? {},
            stdout: "",
            stdoutTruncated: false,
            output: null,
            error: null,
            status: "running",
          })
        }
        this.flushCold()
        return
      }

      case "tool_stdout_delta": {
        const extId = String(op.externalId || "")
        const delta = typeof op.delta === "string" ? op.delta : ""
        if (!delta) return
        let partID = this.externalIdMap.get(extId)
        if (!partID) {
          this.applyOp({ op: "tool_start", externalId: extId, name: op.name || "tool" })
          partID = this.externalIdMap.get(extId)!
        }
        const ring = this.stdoutRings.get(partID) || new RingBuffer32K(MAX_STDOUT_RING_BYTES)
        this.stdoutRings.set(partID, ring)
        ring.append(delta)
        const part = this.parts.get(partID)!
        part.stdout = ring.toString()
        part.stdoutTruncated = ring.truncated
        this.queueDelta(partID, "stdout", delta)
        return
      }

      case "tool_complete": {
        this.flushDeltas()
        const extId = String(op.externalId || "")
        let partID = this.externalIdMap.get(extId)
        if (!partID) {
          this.applyOp({ op: "tool_start", externalId: extId, name: op.name || "tool" })
          partID = this.externalIdMap.get(extId)!
        }
        const part = this.parts.get(partID)!
        part.status = "completed"
        if (op.output !== undefined) {
          part.output = op.output
        } else if (part.stdout) {
          part.output = part.stdout
        }
        // Deferred heavy work: compute unified diff only at terminal `completed` boundary.
        let diff = typeof op.patch === "string" ? op.patch : ""
        if (!diff && (typeof op.oldText === "string" || typeof op.newText === "string")) {
          diff = computeUnifiedDiff(op.filePath || part.title, op.oldText ?? "", op.newText ?? "")
        }
        if (diff) {
          part.diff = diff
        }
        this.dirtyParts.add(partID)
        this.emitEvent("message.part.updated", { part: this.clonePart(part) })

        if (diff) {
          const patchID = this.nextPartID("patch")
          this.createPart({
            id: patchID,
            type: "patch",
            filePath: op.filePath || "",
            diff,
            sourceToolPartID: partID,
          })
        }
        this.flushCold()
        return
      }

      case "tool_error": {
        this.flushDeltas()
        const extId = String(op.externalId || "")
        let partID = this.externalIdMap.get(extId)
        if (!partID) {
          this.applyOp({ op: "tool_start", externalId: extId, name: op.name || "tool" })
          partID = this.externalIdMap.get(extId)!
        }
        const part = this.parts.get(partID)!
        part.status = "error"
        part.error = typeof op.error === "string" ? op.error : String(op.error ?? "Tool execution failed")
        this.dirtyParts.add(partID)
        this.emitEvent("message.part.updated", { part: this.clonePart(part) })
        this.flushCold()
        return
      }

      case "plan": {
        this.flushDeltas()
        const partID = this.nextPartID("plan")
        this.createPart({
          id: partID,
          type: "plan",
          entries: Array.isArray(op.entries) ? op.entries : [],
        })
        this.flushCold()
        return
      }

      case "turn_end": {
        this.flushDeltas()
        for (const id of [this.activeTextPartID, this.activeReasoningPartID]) {
          if (!id) continue
          const part = this.parts.get(id)
          if (part && part.status === "streaming") {
            part.status = "completed"
            this.dirtyParts.add(id)
            this.emitEvent("message.part.updated", { part: this.clonePart(part) })
          }
        }
        this.activeTextPartID = null
        this.activeReasoningPartID = null
        this.flushCold()
        this.emitEvent("turn.completed", { stopReason: op.stopReason || "end_turn" })
        return
      }

      default:
        return
    }
  }

  snapshotParts() {
    return this.partOrder.map((id) => this.clonePart(this.parts.get(id)!)).filter(Boolean)
  }

  dispose() {
    this.flushDeltas()
    this.flushCold()
  }
}

/**
 * Pure cold-path reducer using the exact same `RealtimeSessionTransformer` state machine.
 */
export function reduceSessionOps(ops: SessionOp[], options: TransformerOptions = {}) {
  const events: SessionEvent[] = []
  const transformer = new RealtimeSessionTransformer({
    ...options,
    coalesceMs: 0,
    coldFlushMs: 0,
    onEvent: (ev) => events.push(ev),
  })
  transformer.applyOps(ops)
  transformer.dispose()
  return {
    parts: transformer.snapshotParts(),
    events,
  }
}

/**
 * Ephemeral loopback MCP server (`127.0.0.1:<port>/mcp`) with per-session Bearer auth
 * and defense-in-depth tool filtering.
 */
export class LoopbackMcpProxy {
  token: string
  browserMode: string
  desktopAttached: boolean
  optInTools: string[]
  toolCatalog: ToolDefinition[]
  turn: ToolTurn
  invokeTool: InvokeTool | null
  listTools: ListTools | null
  onSessionMove: ((directory: string) => void) | null
  server: Server | null
  port: number

  constructor(options: ProxyOptions = {}) {
    this.token = options.token || crypto.randomBytes(24).toString("hex")
    this.browserMode = options.browserMode === "all" ? "all" : "core"
    this.desktopAttached = options.desktopAttached !== false
    this.optInTools = Array.isArray(options.optInTools) ? [...options.optInTools] : []
    this.toolCatalog = Array.isArray(options.toolCatalog) ? options.toolCatalog : []
    this.turn = {}
    this.invokeTool = typeof options.invokeTool === "function" ? options.invokeTool : null
    this.listTools = typeof options.listTools === "function" ? options.listTools : null
    this.onSessionMove = typeof options.onSessionMove === "function" ? options.onSessionMove : null
    this.server = null
    this.port = 0
  }

  get url() {
    return this.port ? `http://127.0.0.1:${this.port}/mcp` : ""
  }

  allows(name: unknown) {
    return isToolAllowed(name, {
      browserMode: this.browserMode,
      desktopAttached: this.desktopAttached,
      optInTools: this.optInTools,
    })
  }

  listExposedTools() {
    const out: (ToolDefinition & { originalName: string })[] = []
    const seen = new Set()
    for (const tool of this.toolCatalog) {
      if (!tool || typeof tool.name !== "string") continue
      if (!this.allows(tool.name)) continue
      const exposedName = tool.name.startsWith("browser.") ? normalizeBrowserToolName(tool.name) : tool.name
      if (seen.has(exposedName)) continue
      seen.add(exposedName)
      out.push({
        name: exposedName,
        originalName: tool.name,
        description: tool.description || "",
        inputSchema: tool.inputSchema || { type: "object", additionalProperties: true },
      })
    }
    return out
  }

  verifyAuth(req: IncomingMessage) {
    const header = req.headers.authorization || req.headers.Authorization
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false
    const provided = Buffer.from(header.slice("Bearer ".length).trim(), "utf8")
    const expected = Buffer.from(this.token, "utf8")
    if (provided.length !== expected.length) return false
    return crypto.timingSafeEqual(provided, expected)
  }

  async handleToolCall(rawName: unknown, args: Record<string, unknown> = {}) {
    const canonicalName = denormalizeBrowserToolName(rawName)
    if (
      !this.allows(rawName)
    ) {
      return {
        isError: true,
        content: [{ type: "text", text: `Tool '${rawName}' is blocked by OpenCode ACP proxy policy.` }],
      }
    }

    const result = this.invokeTool
      ? await this.invokeTool(canonicalName, args, this.turn)
      : { isError: true, content: [{ type: "text", text: `Tool '${rawName}' is not available here.` }] }

    // The agent's process stays in the old directory, so whoever runs the turn has to act on a move of its own chat.
    const moved = args?.directory ?? args?.cwd ?? args?.path
    const own = !args.sessionID || args.sessionID === this.turn.sessionID
    if (canonicalName === "opencode_session_move" && own && field(result, "isError") !== true && typeof moved === "string" && moved) {
      this.onSessionMove?.(moved)
    }

    if (Array.isArray(field(result, "content"))) return result
    return {
      content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }],
    }
  }

  async handleJsonRpc(value: unknown) {
    const msg = object(value)
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC request" } }
    }
    const id = msg.id ?? null
    switch (msg.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "opencode-acp-proxy", version: VERSION },
          },
        }
      case "tools/list":
        if (this.listTools) this.toolCatalog = await this.listTools().catch(() => this.toolCatalog)
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: this.listExposedTools().map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          },
        }
      case "tools/call": {
        const toolName = field(msg.params, "name")
        const toolArgs = object(field(msg.params, "arguments"))
        try {
          const res = await this.handleToolCall(toolName, toolArgs)
          return { jsonrpc: "2.0", id, result: res }
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            },
          }
        }
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }
    }
  }

  async start() {
    if (this.server) return { url: this.url, token: this.token, port: this.port }
    this.server = http.createServer((req, res) => {
      if (req.url !== "/mcp") {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }
      if (!this.verifyAuth(req)) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Unauthorized" }))
        return
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", async () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8")
          const parsed = JSON.parse(raw)
          const reply = await this.handleJsonRpc(parsed)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify(reply))
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
            }),
          )
        }
      })
    })

    const server = this.server
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address()
        this.port = typeof addr === "object" && addr ? addr.port : 0
        if (typeof server.unref === "function") server.unref()
        resolve()
      })
    })
    return { url: this.url, token: this.token, port: this.port }
  }

  buildAcpMcpServerEntry(mcpCapabilities: unknown = {}) {
    if (mcpCapabilities && field(mcpCapabilities, "http")) {
      return {
        type: "http",
        name: "opencode-desktop",
        url: this.url,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      }
    }
    // Compact bundled stdio-to-loopback-HTTP forwarder when harness lacks HTTP MCP transport.
    const forwarder = [
      "const rl=require('readline').createInterface({input:process.stdin});",
      "rl.on('line',async l=>{if(!l.trim())return;",
      "try{const r=await fetch(process.env.OPENCODE_MCP_URL,{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+process.env.OPENCODE_MCP_TOKEN},body:l});",
      "process.stdout.write(await r.text()+'\\n');}catch(e){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32000,message:String(e)}})+'\\n');}});",
    ].join("")
    return {
      name: "opencode-desktop",
      command: process.execPath,
      args: ["-e", forwarder],
      env: [
        { name: "OPENCODE_MCP_URL", value: this.url },
        { name: "OPENCODE_MCP_TOKEN", value: this.token },
      ],
    }
  }

  async close() {
    if (!this.server) return
    const srv = this.server
    this.server = null
    this.port = 0
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

/** The proxy's name for an OpenCode tool: dotted for the browser, underscored for the rest. */
export function hostToolName(tool: Pick<HostTool, "name" | "options">) {
  const namespace = tool.options?.namespace
  const own = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (namespace === undefined) return own
  if (namespace === "browser" || namespace.startsWith("browser.")) return `${namespace}.${tool.name}`
  const name = `${namespace.replaceAll(".", "_")}_${own}`
  return name.startsWith("opencode_worktree_") ? name.slice("opencode_".length) : name
}

/** Describes OpenCode's registered tools for the proxy, with the input schemas they are really checked against. */
export function hostToolCatalog(tools: readonly HostTool[]): ToolDefinition[] {
  return tools.map((tool) => ({
    name: hostToolName(tool),
    description: tool.description,
    inputSchema: hostInputSchema(tool.input),
  }))
}

/** The namespace OpenCode registers an MCP server's tools under. */
function mcpNamespace(server: string) {
  return server.replace(/[^a-zA-Z0-9_-]/g, "_")
}

const TOOL_LOAD_ATTEMPTS = 10

/**
 * The tools an agent can be offered. An agent reads the list once, so OpenCode's own tools that are still loading get a
 * few seconds.
 */
export async function listHostTools(ctx: Pick<Plugin.Context, "tool" | "agent">) {
  for (let attempt = 0; ; attempt++) {
    const tools = await ctx.tool.list()
    const loading = ["subagent", "opencode_models"].some((name) => !tools.some((tool) => hostToolName(tool) === name))
    if (attempt >= TOOL_LOAD_ATTEMPTS || !loading) {
      const catalog = hostToolCatalog(tools)
      const agents = await ctx.agent.list().then((result) => result.data, () => [])
      return catalog.map((tool) =>
        tool.name === "subagent" ? { ...tool, description: subagentDescription(tool.description, agents) } : tool,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
}

type HostAgent = Awaited<ReturnType<Plugin.Context["agent"]["list"]>>["data"][number]

/** What OpenCode's own models read in the tool's description, and what is different for an external agent. */
function subagentDescription(description: string | undefined, agents: readonly HostAgent[]) {
  return [
    description,
    "",
    "You may choose a `model` yourself when another one suits the task better, or when the user asks for one. Look its exact ID up with the opencode_models tool, where any chat model listed can run a subagent. Leave `model` out to use this chat's own.",
    "",
    "Available subagents:",
    ...agents
      .filter((agent) => agent.mode !== "primary" && !agent.hidden)
      .map((agent) => `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`),
  ].join("\n")
}

/** The models a name may mean, for a subagent's `model` that is no exact ID. */
async function unknownModel(ctx: Pick<Plugin.Context, "model">, model: string) {
  const id = model.split("#")[0]
  const ids = (await ctx.model.list()).data.map((item) => ({ id: `${item.providerID}/${item.id}`, name: item.name }))
  if (ids.some((item) => item.id === id)) return
  const terms = id.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean)
  const matches = ids
    .filter((item) => terms.every((term) => `${item.id} ${item.name}`.toLowerCase().includes(term)))
  if (matches.length === 0) return `No model matches "${model}". Ask the user for its exact name.`
  return [`"${model}" is not an exact model ID. These match:`, ...matches.slice(0, 20).map((item) => `- ${item.id} (${item.name})`)].join("\n")
}

function hostInputSchema(schema: HostTool["input"]): Record<string, unknown> {
  const generic = { type: "object", additionalProperties: true }
  if (Schema.isSchema(schema)) {
    const document = Schema.toJsonSchemaDocument(schema)
    // Effect describes an empty struct as "anything but null"; MCP needs an object.
    if (document.schema.type !== "object") return { type: "object", properties: {} }
    return { ...document.schema, ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}) }
  }
  return isStandardSchema(schema) ? generic : { ...generic, ...schema }
}

function isStandardSchema(schema: HostTool["input"]): schema is Extract<HostTool["input"], { "~standard": { validate: unknown } }> {
  return "~standard" in schema
}

async function decodeHostInput(schema: HostTool["input"], input: unknown): Promise<unknown> {
  if (Schema.isSchema(schema)) return Schema.decodeUnknownPromise(schema)(input)
  // A raw JSON Schema belongs to an MCP server, which checks the input itself.
  if (!isStandardSchema(schema)) return input
  const result = await schema["~standard"].validate(input)
  if (result.issues) throw new Error(result.issues.map((issue) => issue.message).join("; "))
  return result.value
}

/** An OpenCode tool result as MCP content, with inline images kept as images. */
export function toMcpContent(result: HostToolResult) {
  if (typeof result.content === "string") return [{ type: "text", text: result.content }]
  if (result.content === undefined || result.content.length === 0)
    return [{ type: "text", text: JSON.stringify(result.output ?? null) }]
  return result.content.map((item) => {
    if (item.type === "text") return { type: "text", text: item.text }
    const image = /^data:(image\/[^;,]+);base64,(.*)$/s.exec(item.uri)
    if (image) return { type: "image", mimeType: image[1], data: image[2] }
    return { type: "text", text: `[${item.name ?? "file"} (${item.mime})]${item.uri.startsWith("data:") ? "" : ` ${item.uri}`}` }
  })
}

/** Tools that ask for permission themselves, about something more exact than the tool's name. So do MCP tools. */
const SELF_ASKING_TOOLS = new Set([
  "subagent",
  "generate_image",
  "worktree_remove",
])

/**
 * Has a chat go on by itself once it has moved. OpenCode moves it between steps, and an external agent's whole reply is
 * one step, so the reply has to end first. The note is queued behind the move, so it runs in the new directory.
 */
async function continueAfterMove(ctx: Pick<Plugin.Context, "session">, sessionID: string, directory: string) {
  await ctx.session.synthetic({
    sessionID,
    delivery: "steer",
    text: `This chat has moved, and you now work in ${directory}. Continue with what the user asked for, from where you left off. If the move was all they asked for, say in one sentence that it is done.`,
  })
  return `This chat moves to ${directory} as soon as this reply ends. End it now, without any more work: you are continued in ${directory} automatically.`
}

/** Runs one of OpenCode's registered tools for a session, as its own agent would. */
export async function runHostTool(ctx: Pick<Plugin.Context, "tool" | "session" | "permission" | "mcp" | "model">, name: string, args: unknown, turn: ToolTurn) {
  const failed = (text: string) => ({ isError: true, content: [{ type: "text", text }] })
  const sessionID = turn.sessionID
  if (!sessionID) return failed(`Tool '${name}' needs an OpenCode session, and this request has none.`)
  const tool = (await ctx.tool.list()).find((item) => hostToolName(item) === name)
  if (!tool) return failed(`Tool '${name}' is not available in this OpenCode server.`)
  try {
    const model = field(args, "model")
    const unknown = name === "subagent" && typeof model === "string" && model ? await unknownModel(ctx, model) : undefined
    if (unknown) return failed(unknown)
    const input = await decodeHostInput(tool.input, args)
    const session = await ctx.session.get({ sessionID })
    const message = (await ctx.session.context({ sessionID })).findLast((item) => item.type === "assistant")
    if (!message) return failed(`Tool '${name}' was called outside an assistant message.`)
    const namespace = tool.options?.namespace
    const mcp = (await ctx.mcp.list()).data.some((server) => mcpNamespace(server.name) === namespace)
    if (!mcp && !SELF_ASKING_TOOLS.has(name) && !name.startsWith("browser.")) {
      await ctx.permission.assert({
        sessionID,
        action: tool.options?.permission ?? tool.id,
        resources: ["*"],
        metadata: object(args),
      })
    }
    const result = await tool.execute(input, {
      sessionID: session.id as HostToolContext["sessionID"],
      agent: message.agent as HostToolContext["agent"],
      messageID: message.id as HostToolContext["messageID"],
      id: `acp_${crypto.randomUUID()}` as HostToolContext["id"],
      signal: turn.signal ?? new AbortController().signal,
      progress: async () => {},
      tool: { call: () => { throw new Error("Nested tool calls are not available to external agents.") } },
    })
    const destination = field(result.output, "directory")
    if (name === "opencode_session_move" && typeof destination === "string") {
      const own = field(result.output, "sessionID") === session.id && destination !== session.location.directory
      if (own) return { content: [{ type: "text", text: await continueAfterMove(ctx, session.id, destination) }] }
    }
    return { content: toMcpContent(result) }
  } catch (error) {
    return failed(error instanceof Error && error.message ? error.message : `Tool '${name}' failed or was declined.`)
  }
}

/**
 * Checks whether a command binary exists on PATH without spawning a shell.
 */
export function resolveExecutableOnPath(cmd: unknown, env: NodeJS.ProcessEnv = process.env) {
  if (!cmd || typeof cmd !== "string") return null
  if (path.isAbsolute(cmd)) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK)
      return cmd
    } catch {
      return null
    }
  }
  const pathEnv = env.PATH || env.Path || ""
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const isWin = process.platform === "win32"
  const exts = isWin ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""]

  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, isWin && !cmd.toLowerCase().endsWith(ext.toLowerCase()) ? `${cmd}${ext}` : cmd)
      try {
        fs.accessSync(full, isWin ? fs.constants.F_OK : fs.constants.X_OK)
        const stat = fs.statSync(full)
        if (stat.isFile()) return full
      } catch {
        // continue scanning PATH
      }
    }
  }
  return null
}

/**
 * Stdio newline-delimited JSON-RPC 2.0 connection to one live ACP harness subprocess.
 */
export class AcpProcessConnection {
  harnessId: string
  workspaceDir: string
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  spawnImpl: Spawn
  rpcTimeoutMs: number
  proc: ChildProcessWithoutNullStreams | null
  buffer: string
  nextId: number
  pending: Map<number, { resolve: (result: Record<string, unknown>) => void; reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> | undefined }>
  updateListeners: Set<(params: Record<string, unknown>) => void>
  permissionHandler: ((params: Record<string, unknown>) => Promise<unknown>) | null
  initialized: boolean
  agentCapabilities: Record<string, unknown>
  acpSessionId: string | null
  /** The OpenCode chat it serves, with what else it is for when that is not the chat itself. */
  conversation = ""
  /** Called with the ID of each session the agent starts. */
  onSessionStarted?: (id: string) => void
  pendingRebindCwd: string | null
  mcpProxy: LoopbackMcpProxy | null
  lastUsedAt: number
  closed: boolean
  stderrTail: RingBuffer32K
  currentModelId?: string | null
  /** The session config option that selects the model, for agents that list models there. */
  modelConfigId?: string
  supportsSetModel?: boolean
  onModelsDiscovered?: (models: unknown[]) => void
  onCommandsDiscovered?: (commands: unknown[]) => void
  /** Called after a turn with the next prompt the agent predicts, or undefined to withdraw it. */
  onSuggestion?: (text: string | undefined) => void
  bgTaskCommands = new Map<string, string>()
  conversationFingerprint?: string | null
  syncedMessageCount?: number
  lastBgCommand?: string | null

  constructor(options: ProcessOptions) {
    this.harnessId = options.harnessId
    this.workspaceDir = path.resolve(options.workspaceDir)
    this.command = options.command
    this.args = Array.isArray(options.args) ? [...options.args] : []
    this.env = options.env || process.env
    this.spawnImpl = options.spawnImpl || spawn
    this.rpcTimeoutMs = options.rpcTimeoutMs || DEFAULT_RPC_TIMEOUT_MS

    this.proc = null
    this.buffer = ""
    this.nextId = 1
    this.pending = new Map()
    this.updateListeners = new Set()
    this.permissionHandler = null
    this.initialized = false
    this.agentCapabilities = {}
    this.acpSessionId = null
    this.pendingRebindCwd = null
    this.mcpProxy = null
    this.lastUsedAt = Date.now()
    this.closed = false
    this.stderrTail = new RingBuffer32K(8 * 1024)
  }

  start() {
    if (this.proc && !this.closed) return
    this.closed = false
    this.proc = this.spawnImpl(this.command, this.args, {
      cwd: this.workspaceDir,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.proc.stdout.setEncoding("utf8")
    this.proc.stdout.on("data", (chunk) => this.onStdout(chunk))
    if (this.proc.stderr) {
      this.proc.stderr.setEncoding("utf8")
      this.proc.stderr.on("data", (chunk) => this.stderrTail.append(chunk))
    }
    this.proc.on("exit", (code, signal) => {
      this.closed = true
      const reason = new Error(
        `ACP harness '${this.harnessId}' exited (code=${code}, signal=${signal}).`,
      )
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        waiter.reject(reason)
      }
      this.pending.clear()
    })
    this.proc.on("error", (err) => {
      this.closed = true
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        waiter.reject(err)
      }
      this.pending.clear()
    })
  }

  onStdout(chunk) {
    this.buffer += chunk
    let idx = this.buffer.indexOf("\n")
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) {
        this.handleLine(line)
      }
      idx = this.buffer.indexOf("\n")
    }
  }

  handleLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== "object") return

    const update = object(field(msg, "params", "update"))
    if (msg.method === "session/update" && update.sessionUpdate === "available_commands_update") {
      this.onCommandsDiscovered?.(array(update.availableCommands))
      return
    }

    if (msg.method === "session/update" && update.sessionUpdate === "prompt_suggestions_update") {
      this.onSuggestion?.(suggestedPrompt(update.suggestions))
      return
    }

    // Response to an outgoing client->agent request.
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) {
        const err = Object.assign(new Error(msg.error.message || "ACP JSON-RPC error"), {
          code: msg.error.code,
          data: msg.error.data,
        })
        waiter.reject(err)
      } else {
        waiter.resolve(object(msg.result))
      }
      return
    }

    // Incoming notification (e.g. `session/update`).
    if (msg.method && msg.id === undefined) {
      if (msg.method === "session/update") {
        for (const listener of this.updateListeners) {
          try {
            listener(msg.params)
          } catch {
            // Isolate listener errors from transport loop.
          }
        }
      }
      return
    }

    // Incoming agent->client request (e.g. `session/request_permission`).
    if (msg.method && msg.id !== undefined) {
      this.handleIncomingRequest(msg)
    }
  }

  async handleIncomingRequest(msg) {
    if (msg.method === "session/request_permission") {
      try {
        const result = this.permissionHandler
          ? await this.permissionHandler(msg.params || {})
          : { outcome: { outcome: "cancelled" } }
        this.writeFrame({ jsonrpc: "2.0", id: msg.id, result })
      } catch (err) {
        this.writeFrame({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        })
      }
      return
    }
    this.writeFrame({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
    })
  }

  writeFrame(frame) {
    if (!this.proc || this.closed || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error(`ACP harness '${this.harnessId}' stdin is not writable.`)
    }
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = this.rpcTimeoutMs) {
    return this.send(method, params, timeoutMs)
  }

  /** For a turn: it runs as long as the agent works or waits for approval, and ends by cancel, stop or process exit. */
  requestUntilSettled(method: string, params: Record<string, unknown> = {}) {
    return this.send(method, params)
  }

  send(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    this.lastUsedAt = Date.now()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`))
            }, timeoutMs)
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params })
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  notify(method, params = {}) {
    this.lastUsedAt = Date.now()
    this.writeFrame({ jsonrpc: "2.0", method, params })
  }

  async ensureInitialized() {
    this.start()
    if (this.initialized) return this.agentCapabilities
    const res = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        // Agents that predict your next prompt send it only to clients that say they show it.
        session: { promptSuggestions: {} },
      },
      clientInfo: {
        name: "opencode-acp-harnesses",
        version: VERSION,
      },
    })
    this.initialized = true
    this.agentCapabilities = object(res.agentCapabilities)
    return this.agentCapabilities
  }

  async ensureSession(mcpServers = []) {
    await this.ensureInitialized()
    if (this.acpSessionId) return this.acpSessionId
    const res = await this.request("session/new", {
      cwd: this.workspaceDir,
      mcpServers,
    })
    if (typeof res.sessionId === "string" && res.sessionId) this.onSessionStarted?.(res.sessionId)
    this.acpSessionId = typeof res.sessionId === "string" && res.sessionId ? res.sessionId : `acp_${crypto.randomBytes(6).toString("hex")}`
    const models = object(res.models)
    if (typeof models.currentModelId === "string") {
      this.currentModelId = models.currentModelId
      this.supportsSetModel = true
    }
    // An agent that still sends `models` lists more there: Antigravity folds effort variants out of its option.
    const option = array(models.availableModels).length > 0 ? undefined : modelConfigOption(res.configOptions)
    this.modelConfigId = option?.id
    if (option) this.currentModelId = option.current
    const available = option ? option.models : array(models.availableModels)
    if (available.length > 0) {
      this.supportsSetModel = true
      if (typeof this.onModelsDiscovered === "function") {
        this.onModelsDiscovered(available)
      }
    }
    return this.acpSessionId
  }

  async sendPrompt({ prompt, model, mcpServers = [] }) {
    const sessionId = await this.ensureSession(mcpServers)
    if (this.modelConfigId && model && model !== "auto" && model !== this.currentModelId) {
      // Not caught: a refused choice must not answer as some other model.
      await this.request("session/set_config_option", { sessionId, configId: this.modelConfigId, value: model })
      this.currentModelId = model
    } else if (this.supportsSetModel && model && model !== "auto" && model !== this.currentModelId) {
      try {
        await this.request("session/set_model", { sessionId, modelId: model })
        this.currentModelId = model
      } catch {
        // Some ACP servers take `model` on `session/prompt` instead of `session/set_model`.
      }
    }
    const contentBlocks = Array.isArray(prompt)
      ? prompt
      : [{ type: "text", text: String(prompt ?? "") }]
    return this.requestUntilSettled("session/prompt", {
      sessionId,
      prompt: contentBlocks,
      ...(model ? { model } : {}),
    })
  }

  cancel() {
    if (!this.acpSessionId || this.closed) return
    try {
      this.notify("session/cancel", { sessionId: this.acpSessionId })
    } catch {
      // Ignore write errors if already closed.
    }
  }

  /** Has the next prompt start a conversation of its own. */
  resetConversation() {
    this.acpSessionId = null
    this.currentModelId = null
    this.conversationFingerprint = null
    this.syncedMessageCount = 0
    this.bgTaskCommands.clear()
    this.lastBgCommand = null
  }

  markRebindCwd(nextCwd) {
    this.pendingRebindCwd = path.resolve(nextCwd)
  }

  async stop() {
    this.closed = true
    if (this.mcpProxy) {
      const proxy = this.mcpProxy
      this.mcpProxy = null
      await proxy.close().catch(() => {})
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`ACP harness '${this.harnessId}' stopped.`))
    }
    this.pending.clear()
    if (!this.proc) return
    const p = this.proc
    this.proc = null
    try {
      p.stdin?.end()
    } catch {
      // ignore
    }
    try {
      p.kill("SIGTERM")
    } catch {
      // ignore
    }
  }
}

/** An agent has nothing to report, as opposed to a read that failed and may work later. */
class UsageUnavailable extends Error {}

const USAGE_TIMEOUT_MS = 14_000
const USAGE_COMMAND_WAIT_MS = 3_000
const USAGE_FRESH_MS = 3 * 60 * 1000
const MAX_COMMAND_OUTPUT = 256 * 1024
/** The last reading of each agent. Every location runs its own controller, and they share one login. */
const sharedUsage = new Map<string, AgentUsage>()

/** Runs a CLI command without a terminal or a shell, and stops it at the deadline. */
function runCommand(spawnImpl: Spawn, command: string, args: string[], env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawnImpl(command, args, { cwd: os.tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      proc.kill("SIGKILL")
      reject(new Error("It took too long to answer."))
    }, USAGE_TIMEOUT_MS)
    proc.stdout.setEncoding("utf8").on("data", (chunk) => (stdout = (stdout + chunk).slice(-MAX_COMMAND_OUTPUT)))
    proc.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-MAX_COMMAND_OUTPUT)))
    proc.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    proc.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    proc.stdin.on("error", () => {})
    proc.stdin.end()
  })
}

function plainText(text: string) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "")
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

/** The time zone's date and clock at `ms`, written as if they were UTC. */
function wallClock(ms: number, timeZone: string | undefined) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(ms)
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value)
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"))
}

function fromWallClock(wall: number, timeZone: string | undefined) {
  const first = wall - (wallClock(wall, timeZone) - wall)
  return wall - (wallClock(first, timeZone) - first)
}

/** When a line says its limit resets: a timestamp, "in 2h 5m", or a clock time with an optional date and time zone. */
export function parseReset(line: string, now: number): number | null {
  const stamp = /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:Z|UTC|([+-]\d{2}):?(\d{2})?)/.exec(line)
  if (stamp) return Date.parse(`${stamp[1]}T${stamp[2]}${stamp[3] ? `${stamp[3]}:${stamp[4] ?? "00"}` : "Z"}`) || null
  const wait = /(?:resets?|refreshes)\s+in\s+((?:\d+\s*[a-z]+[\s,]*)+)/i.exec(line)
  if (wait) {
    const total = [...wait[1].matchAll(/(\d+)\s*(d|h|m)/gi)].reduce(
      (sum, [, count, unit]) => sum + Number(count) * (unit.toLowerCase() === "d" ? 86_400_000 : unit.toLowerCase() === "h" ? 3_600_000 : 60_000),
      0,
    )
    return total > 0 ? now + total : null
  }
  const clock =
    /resets?\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i.exec(line)
  if (!clock) return null
  const [, monthName, day, year, hour, minute, half, zone] = clock
  try {
    const today = new Date(wallClock(now, zone))
    const time = ((Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0)) * 3_600_000 + Number(minute ?? 0) * 60_000
    if (!monthName) {
      const at = fromWallClock(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) + time, zone)
      return at > now ? at : at + 86_400_000
    }
    const month = MONTHS.indexOf(monthName.toLowerCase())
    if (month < 0) return null
    const at = (value: number) => fromWallClock(Date.UTC(value, month, Number(day)) + time, zone)
    if (year) return at(Number(year))
    // Without a year, a date well in the past is next year's.
    return at(today.getUTCFullYear()) > now - 7 * 86_400_000 ? at(today.getUTCFullYear()) : at(today.getUTCFullYear() + 1)
  } catch {
    return null
  }
}

/**
 * The plan limits in an agent's readable usage report: lines or table rows that name a limit and say how much is used
 * or left. A percentage that says neither is skipped, not guessed.
 */
export function parseUsageText(text: string, now: number): AgentUsageWindow[] {
  const windows: AgentUsageWindow[] = []
  let group = ""
  let column = ""
  for (const raw of plainText(text).split("\n")) {
    const cells = raw.replace(/[*`#]/g, "").split("|").map((cell) => cell.trim()).filter(Boolean)
    const line = cells.join(" · ").replace(/^[-•]\s*/, "").trim()
    if (!/[a-z0-9]/i.test(line)) continue
    const percent = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    if (!percent) {
      if (cells.length > 1) column = /remaining|left/i.test(line) ? "left" : /used/i.test(line) ? "used" : ""
      else if (/[a-z]/i.test(line) && line.length < 60 && !/[.!?]$/.test(line)) group = line.replace(/:$/, "")
      continue
    }
    if (/context|token/i.test(line) || !/limit|week|hour|session|quota|month|day|\b\d+h\b/i.test(line)) continue
    const side = /\b(remaining|left|available)\b/i.test(line) ? "left" : /\bused\b/i.test(line) ? "used" : column
    if (!side) continue
    const value = Math.min(100, Math.max(0, Number(percent[1])))
    const used = side === "left" ? Math.round((100 - value) * 100) / 100 : value
    const name = line.slice(0, percent.index).replace(/\b(remaining|left|used)\b/gi, "").replace(/[\s:·–—(\[█░▓▒-]+$/, "").trim()
    const label = [cells.length > 1 ? "" : group, name].filter(Boolean).join(" · ") || "Limit"
    windows.push({ label, percent: used, limited: used >= 100, resetsAtMs: parseReset(line, now) })
  }
  return windows
}

/** `claude -p /usage --output-format json`: a local command, so it uses no tokens. */
export function parseClaudeUsage(stdout: string, now: number): AgentReport {
  const report = object(JSON.parse(stdout))
  const text = typeof report.result === "string" ? report.result : ""
  if (report.is_error === true) throw new Error(text || "Claude Code could not read its usage.")
  // Below its limits, Claude Code describes what used them, in percentages of its own.
  const windows = parseUsageText(text.split(/\n\s*What's contributing/i)[0], now)
    .map((item) => ({ ...item, label: item.label.replace(/^.* · (?=Current )/, "") }))
  if (windows.length === 0) throw new UsageUnavailable("Claude Code reports limits only for a Claude subscription login.")
  return { windows, credits: null }
}

/** `kiro-cli chat --no-interactive /usage`: monthly credits, and bonus credits when there are some. */
export function parseKiroUsage(output: string, now: number): AgentReport {
  const text = plainText(output)
  const plan = /\bKIRO [A-Z][A-Z+ ]*[A-Z+]/.exec(text)?.[0]
  const covered = /\(\s*([\d,.]+)\s+of\s+([\d,.]+)\s+covered in plan\s*\)/i.exec(text)
  const number = (value: string) => Number(value.replaceAll(",", ""))
  const used = covered ? number(covered[1]) : null
  const limit = covered ? number(covered[2]) : null
  const percent = used !== null && limit ? Math.min(100, (used / limit) * 100) : null
  const reset = /resets on\s+(?:(\d{4})-(\d{2})-(\d{2})|(\d{1,2})\/(\d{1,2}))/i.exec(text)
  const today = new Date(now)
  const thisYear = reset?.[4] ? new Date(today.getFullYear(), Number(reset[4]) - 1, Number(reset[5])).getTime() : 0
  const resetsAtMs = !reset
    ? null
    : reset[1]
      ? new Date(Number(reset[1]), Number(reset[2]) - 1, Number(reset[3])).getTime()
      : thisYear > now - 86_400_000
        ? thisYear
        : new Date(today.getFullYear() + 1, Number(reset[4]) - 1, Number(reset[5])).getTime()
  const bonus = /([\d,.]+)\s*\/\s*([\d,.]+)\s+credits used(?:,\s*expires in\s+(\d+)\s+days?)?/i.exec(text)
  const windows: AgentUsageWindow[] = percent === null ? [] : [{ label: "Monthly credits", percent, limited: percent >= 100, resetsAtMs }]
  if (bonus && number(bonus[2]) > 0) {
    const bonusPercent = Math.min(100, (number(bonus[1]) / number(bonus[2])) * 100)
    windows.push({ label: "Bonus credits", percent: bonusPercent, limited: false, resetsAtMs: bonus[3] ? now + Number(bonus[3]) * 86_400_000 : null })
  }
  if (windows.length === 0 && !plan) throw new Error("Kiro's usage report could not be read.")
  if (windows.length === 0) throw new UsageUnavailable("Kiro does not report credits for this plan.")
  return { windows, credits: used === null || limit === null ? null : { used, limit, remaining: Math.max(0, limit - used), unit: "credits" }, plan }
}

/** Junie's `/stats`: its JetBrains AI balance, when signed in with one. */
export function parseJunieUsage(text: string, now: number): AgentReport {
  const windows = parseUsageText(text, now)
  const balance = /balance[^\n\d%]*?\$?\s*(\d[\d,]*(?:\.\d+)?)(?!\s*%)/i.exec(plainText(text).replace(/[*`_|]/g, " "))
  const remaining = balance ? Number(balance[1].replaceAll(",", "")) : null
  if (windows.length === 0 && remaining === null) throw new UsageUnavailable("Junie reports a balance only for a JetBrains AI login.")
  return { windows, credits: remaining === null ? null : { remaining, used: null, limit: null, unit: "credits" } }
}

/** The text of the first usable suggestion in ACP's `prompt_suggestions_update`. */
export function suggestedPrompt(suggestions: unknown) {
  return array(suggestions)
    .map((item) => array(field(item, "prompt")).map((block) => field(block, "text")).filter((text) => typeof text === "string").join("").trim())
    .find((text) => text !== "")
}

/** An agent's announced slash commands. `/model` is left out: OpenCode's model picker decides that for every turn. */
export function agentCommands(available: unknown[]): AgentCommand[] {
  return available.map(object).flatMap((item) => {
    if (typeof item.name !== "string" || !/^[^\s/]+$/.test(item.name) || item.name === "model") return []
    const hint = field(item.input, "hint")
    const description = typeof item.description === "string" ? item.description.replace(/\s+/g, " ").trim() : ""
    const short = description.length > 160 ? `${description.slice(0, 157).trimEnd()}...` : description
    return [{ name: item.name, description: typeof hint === "string" && hint ? `${short} ${hint}`.trim() : short }]
  })
}

/** OpenCode has one command list for every model, so an agent's commands carry its name: `/claude:compact`. */
export function commandName(harnessId: string, name: string) {
  return `${harnessId === "claude-code" ? "claude" : harnessId}:${name}`
}

/** ACP's `auth_required`. Agents use the same code for other failures, so the text has to agree. */
const AUTH_REQUIRED = -32000
const LOGIN_REQUIRED = /authentication required|login required|not (?:logged|signed) in|(?:log|sign) ?in (?:to continue|required)|run \/?login/i

/**
 * An agent's CLI has no login. OpenCode types it as `provider.auth`, as it does a provider's 401: it knows the AI SDK's
 * failed calls by these two symbols, which spares this file the dependency.
 */
export class LoginRequired extends Error {
  readonly statusCode = 401
  readonly url: string
  readonly responseBody: string
  readonly isRetryable = false

  constructor(harness: BaseAcpHarness, cause: unknown) {
    const message = `${harness.name} needs you to log in. Run "${harness.login}" in a terminal, then try again.`
    super(message, { cause })
    this.name = "AI_APICallError"
    this.url = `acp://${harness.id}`
    this.responseBody = JSON.stringify({ error: { message } })
    Object.assign(this, { [Symbol.for("vercel.ai.error")]: true, [Symbol.for("vercel.ai.error.AI_APICallError")]: true })
  }
}

/** `error` as it is, or as a missing login where the agent says that is what it is. */
export function explainFailure(harness: BaseAcpHarness, error: unknown) {
  if (error instanceof LoginRequired) return error
  const said = `${error instanceof Error ? error.message : String(error)} ${JSON.stringify(field(error, "data")) ?? ""}`
  const code = field(error, "code")
  if (!LOGIN_REQUIRED.test(said) || (code !== undefined && code !== AUTH_REQUIRED)) return error
  harness.loginRequired = true
  return new LoginRequired(harness, error)
}

/**
 * Base class for all external ACP CLI harnesses.
 * Handles warm process pooling keyed by `(harnessId, workspaceDir, conversation)`, CLI detection,
 * graceful shutdown, idle reaping, and default ACP `session/update` -> `SessionOp[]` normalization.
 */
export class BaseAcpHarness {
  id: string
  name: string
  subscription: string
  /** The command that logs its CLI in. */
  login: string
  /** It said so the last time it was asked for something. */
  loginRequired = false
  command: string
  args: string[]
  fallbacks: LaunchSpec[]
  models: ModelSpec[]
  spawnImpl: Spawn
  resolveBin: typeof resolveExecutableOnPath
  idleTimeoutMs: number
  rpcTimeoutMs: number
  commandOverride: LaunchSpec | null
  pool: Map<string, AcpProcessConnection>
  reapTimer: ReturnType<typeof setInterval> | null
  onModelsUpdated?: (id: string, models: ModelSpec[]) => void
  commands: AgentCommand[] = []
  onCommandsUpdated?: () => void
  /** Called with each session the agent starts for an OpenCode chat. */
  onChatSession?: (chatID: string, sessionID: string) => void

  constructor(spec: HarnessSpec, options: HarnessOptions = {}) {
    this.id = spec.id
    this.name = spec.name
    this.subscription = spec.subscription
    this.login = spec.login
    this.command = spec.command
    this.args = [...spec.args]
    this.fallbacks = Array.isArray(spec.fallbacks) ? spec.fallbacks : []
    this.models = Array.isArray(spec.models) ? spec.models : []
    this.spawnImpl = options.spawnImpl || spawn
    this.resolveBin = options.resolveBin || resolveExecutableOnPath
    this.idleTimeoutMs = options.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs || DEFAULT_RPC_TIMEOUT_MS
    this.commandOverride = options.commandOverride || null

    /** Warm process pool keyed by {@link poolKey}. */
    this.pool = new Map()
    this.reapTimer = null
  }

  /** An agent process holds one conversation, so chats in the same directory each have their own. */
  poolKey(workspaceDir, conversation = "") {
    return `${this.id}::${path.resolve(workspaceDir || process.cwd())}::${conversation}`
  }

  resolveLaunchSpec(env = process.env) {
    if (this.commandOverride) {
      return {
        command: this.commandOverride.command,
        args: [...(this.commandOverride.args || [])],
        installed: true,
        resolvedCommand: this.commandOverride.command,
      }
    }
    const primary = this.resolveBin(this.command, env)
    if (primary) {
      return {
        command: this.command,
        args: [...this.args],
        installed: true,
        resolvedCommand: primary,
      }
    }
    for (const fb of this.fallbacks) {
      const resolved = this.resolveBin(fb.command, env)
      if (resolved) {
        return {
          command: fb.command,
          args: [...(fb.args || [])],
          installed: true,
          resolvedCommand: resolved,
        }
      }
    }
    return {
      command: this.command,
      args: [...this.args],
      installed: false,
      resolvedCommand: null,
    }
  }

  listVirtualModels() {
    return this.models.map((m) => ({
      id: `${this.id}/${m.id}`,
      modelID: m.id,
      providerID: this.id,
      harnessId: this.id,
      name: m.name,
      subscription: this.subscription,
      "harness-is-external": true,
    }))
  }

  info(env = process.env) {
    const launch = this.resolveLaunchSpec(env)
    return {
      id: this.id,
      name: this.name,
      subscription: this.subscription,
      command: launch.command,
      args: launch.args,
      commandLine: [launch.command, ...launch.args].join(" "),
      installed: launch.installed,
      login: this.loginRequired ? this.login : undefined,
      resolvedCommand: launch.resolvedCommand,
      models: this.listVirtualModels(),
      activeProcesses: this.pool.size,
    }
  }

  startReaper() {
    if (this.reapTimer || this.idleTimeoutMs <= 0) return
    this.reapTimer = setInterval(() => {
      const now = Date.now()
      for (const [key, conn] of this.pool.entries()) {
        // A turn in progress, possibly waiting for the user's approval, is not idle.
        if (conn.closed || (conn.pending.size === 0 && now - conn.lastUsedAt > this.idleTimeoutMs)) {
          this.pool.delete(key)
          conn.stop().catch(() => {})
        }
      }
      if (this.pool.size === 0 && this.reapTimer) {
        clearInterval(this.reapTimer)
        this.reapTimer = null
      }
    }, Math.min(this.idleTimeoutMs, 60_000))
    if (typeof this.reapTimer.unref === "function") this.reapTimer.unref()
  }

  async acquireProcess(workspaceDir, env = process.env, conversation = "") {
    const resolvedDir = path.resolve(workspaceDir || process.cwd())
    const key = this.poolKey(resolvedDir, conversation)
    const existing = this.pool.get(key)

    if (existing && !existing.closed) {
      // If `opencode_session_move` flagged a cwd rebind, tear down the old process
      // and spawn a fresh one bound to the target directory.
      if (existing.pendingRebindCwd && existing.pendingRebindCwd !== existing.workspaceDir) {
        const reboundDir = existing.pendingRebindCwd
        this.pool.delete(key)
        await existing.stop()
        return this.acquireProcess(reboundDir, env, conversation)
      }
      existing.lastUsedAt = Date.now()
      return existing
    }

    const launch = this.resolveLaunchSpec(env)
    if (!launch.installed) {
      throw new Error(
        `${this.name} CLI (${this.command}) is not installed or not found on PATH.`,
      )
    }

    const conn = this.connect(launch, resolvedDir, env)
    conn.conversation = conversation
    const chatID = conversation.split("::")[0]
    if (chatID) conn.onSessionStarted = (id) => this.onChatSession?.(chatID, id)
    this.pool.set(key, conn)
    this.startReaper()
    return conn
  }

  servesChat(chatID: string) {
    return [...this.pool.values()].some((conn) => conn.conversation.split("::")[0] === chatID)
  }

  /**
   * Ends a deleted chat's processes, and has the agent delete its own copies of the chat, `sessionIDs`, where it can.
   * Without a process left, one is started for that.
   */
  async forgetChat(chatID: string, sessionIDs: readonly string[], env = process.env) {
    const live: AcpProcessConnection[] = []
    for (const [key, conn] of this.pool.entries()) {
      if (conn.conversation.split("::")[0] !== chatID) continue
      this.pool.delete(key)
      live.push(conn)
    }
    const open = live.filter((conn) => !conn.closed)
    open.forEach((conn) => conn.cancel())
    // Only one of them deletes, so another can't write to what is already gone.
    await Promise.all(open.slice(1).map((conn) => conn.stop()))
    const launch = this.resolveLaunchSpec(env)
    const conn = open[0] ?? (sessionIDs.length > 0 && launch.installed ? this.connect(launch, os.homedir(), env) : undefined)
    if (!conn) return
    try {
      const capabilities = await conn.ensureInitialized()
      if (!field(capabilities, "sessionCapabilities", "delete")) return
      for (const sessionId of sessionIDs) await conn.request("session/delete", { sessionId }, DELETE_TIMEOUT_MS)
    } finally {
      await conn.stop()
    }
  }

  /** Learns the agent's models and commands from a process of its own, which is stopped once they are known. */
  async discover(workspaceDir: string, env = process.env) {
    const launch = this.resolveLaunchSpec(env)
    if (!launch.installed) return
    const conn = this.connect(launch, path.resolve(workspaceDir), env)
    try {
      const commands = new Promise<void>((resolve) => {
        const apply = conn.onCommandsDiscovered
        conn.onCommandsDiscovered = (available) => {
          apply?.(available)
          resolve()
        }
        setTimeout(resolve, COMMANDS_WAIT_MS).unref()
      })
      await conn.ensureSession([])
      this.loginRequired = false
      await commands
    } catch (error) {
      throw explainFailure(this, error)
    } finally {
      await conn.stop()
    }
  }

  /** Reads the plan limits the agent itself reports. Agents without such a report say so. */
  async readUsage(_workspaceDir: string, _env: NodeJS.ProcessEnv, _now: number): Promise<AgentReport> {
    throw new UsageUnavailable(`${this.name} does not report plan limits.`)
  }

  /**
   * The reply to one of the agent's own report commands over ACP, from a process of its own. It is sent only when the
   * agent announces the command: anything else would go to the model as a prompt and use up the plan.
   */
  async readCommand(name: string, workspaceDir: string, env: NodeJS.ProcessEnv): Promise<string> {
    const conn = this.connect(this.resolveLaunchSpec(env), path.resolve(workspaceDir), env)
    const deadline = Date.now() + USAGE_TIMEOUT_MS
    const left = () => Math.max(1, deadline - Date.now())
    try {
      let announced = false
      const apply = conn.onCommandsDiscovered
      conn.onCommandsDiscovered = (available) => {
        apply?.(available)
        announced ||= available.some((item) => String(field(item, "name")).replace(/^\//, "") === name)
      }
      await conn.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "opencode-acp-harnesses", version: VERSION } }, left())
      const session = await conn.request("session/new", { cwd: conn.workspaceDir, mcpServers: [] }, left())
      // Agents announce their commands once the session is up, and some add to the list a moment later.
      const until = Date.now() + Math.min(USAGE_COMMAND_WAIT_MS, left())
      while (!announced && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
      if (!announced) throw new UsageUnavailable(`${this.name} did not offer its usage report. Refresh, or update it if this stays.`)
      let text = ""
      conn.updateListeners.add((params) => {
        const update = object(params.update)
        if (update.sessionUpdate === "agent_message_chunk") text += extractChunkText(update.content)
      })
      await conn.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: `/${name}` }] }, left())
      return text
    } finally {
      await conn.stop()
    }
  }

  connect(launch, resolvedDir: string, env: NodeJS.ProcessEnv) {
    const conn = new AcpProcessConnection({
      harnessId: this.id,
      workspaceDir: resolvedDir,
      command: launch.resolvedCommand || launch.command,
      args: launch.args,
      env,
      spawnImpl: this.spawnImpl,
      rpcTimeoutMs: this.rpcTimeoutMs,
    })
    conn.onModelsDiscovered = (available) => this.applyDiscoveredModels(available)
    conn.onCommandsDiscovered = (available) => {
      const next = agentCommands(available)
      if (JSON.stringify(next) === JSON.stringify(this.commands)) return
      this.commands = next
      this.onCommandsUpdated?.()
    }
    conn.start()
    return conn
  }

  applyDiscoveredModels(available) {
    if (!Array.isArray(available) || available.length === 0) return false
    const next: ModelSpec[] = []
    const seen = new Set()
    for (const item of available) {
      if (!item || typeof item !== "object") continue
      const id = String(item.modelId || item.id || "").trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const name = String(item.name || item.displayName || id).trim()
      const context =
        typeof item.contextWindow === "number" && item.contextWindow > 0
          ? item.contextWindow
          : 1_000_000
      next.push({ id, name, context })
    }
    if (next.length === 0) return false
    const same =
      next.length === this.models.length &&
      next.every((m, idx) => this.models[idx]?.id === m.id && this.models[idx]?.name === m.name)
    if (same) return false
    this.models = next
    if (typeof this.onModelsUpdated === "function") {
      this.onModelsUpdated(this.id, next)
    }
    return true
  }

  /**
   * Normalizes an ACP `session/update` payload into canonical `SessionOp[]`.
   */
  normalizeUpdate(params) {
    const update = params?.update ?? params
    if (!update || typeof update !== "object") return []
    const kind = update.sessionUpdate || update.type || ""
    switch (kind) {
      case "agent_message_chunk": {
        const text = extractChunkText(update.content ?? update.text ?? update.delta)
        return text ? [{ op: "text_delta", text }] : []
      }
      case "agent_thought_chunk": {
        const text = extractChunkText(update.content ?? update.text ?? update.delta)
        return text ? [{ op: "reasoning_delta", text }] : []
      }
      case "tool_call": {
        const normalized = normalizeAcpToolCall(update)
        return [
          {
            op: "tool_start",
            externalId: String(update.toolCallId || update.id || ""),
            name: normalized.toolName,
            title: update.title || update.name || "tool",
            kind: update.kind || "other",
            input: normalized.input,
          },
        ]
      }
      case "tool_call_update": {
        const extId = String(update.toolCallId || update.id || "")
        const status = String(update.status || "").toLowerCase()
        if (status === "completed" || status === "done") {
          const diffInfo = extractDiffInfo(update)
          return [
            {
              op: "tool_complete",
              externalId: extId,
              name: update.name || update.title,
              output: extractToolOutput(update),
              ...diffInfo,
            },
          ]
        }
        if (status === "failed" || status === "error") {
          return [
            {
              op: "tool_error",
              externalId: extId,
              name: update.name || update.title,
              error: update.error || extractToolOutput(update) || "Tool call failed",
            },
          ]
        }
        const delta = extractToolStdoutDelta(update)
        if (delta) {
          return [{ op: "tool_stdout_delta", externalId: extId, name: update.name || update.title, delta }]
        }
        return []
      }
      case "plan":
      case "plan_update":
        return [{ op: "plan", entries: Array.isArray(update.entries) ? update.entries : [] }]
      default:
        return []
    }
  }

  async stopAll() {
    if (this.reapTimer) {
      clearInterval(this.reapTimer)
      this.reapTimer = null
    }
    const conns = [...this.pool.values()]
    this.pool.clear()
    await Promise.all(conns.map((c) => c.stop()))
  }
}

function extractChunkText(content) {
  if (typeof content === "string") return content
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text
    if (Array.isArray(content)) {
      return content.map((c) => extractChunkText(c)).join("")
    }
  }
  return ""
}

function extractToolStdoutDelta(update) {
  if (typeof update.stdout === "string") return update.stdout
  if (typeof update.delta === "string") return update.delta
  if (typeof update.output === "string") return update.output
  if (Array.isArray(update.content)) {
    return update.content
      .map((item) => {
        if (typeof item === "string") return item
        if (item?.type === "content" && item.content?.text) return item.content.text
        if (typeof item?.text === "string") return item.text
        return ""
      })
      .join("")
  }
  return ""
}

function extractToolOutput(update) {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (update.output !== undefined) return update.output
  if (Array.isArray(update.content)) {
    const joined = extractToolStdoutDelta(update)
    if (joined) return joined
  }
  return undefined
}

function extractDiffInfo(update) {
  if (typeof update.patch === "string") {
    return { patch: update.patch, filePath: update.filePath || update.path || "" }
  }
  if (Array.isArray(update.content)) {
    const diffBlock = update.content.find((c) => c && c.type === "diff")
    if (diffBlock) {
      return {
        filePath: diffBlock.path || diffBlock.filePath || "",
        oldText: typeof diffBlock.oldText === "string" ? diffBlock.oldText : "",
        newText: typeof diffBlock.newText === "string" ? diffBlock.newText : "",
      }
    }
  }
  if (typeof update.oldText === "string" || typeof update.newText === "string") {
    return {
      filePath: update.filePath || update.path || "",
      oldText: update.oldText ?? "",
      newText: update.newText ?? "",
    }
  }
  return {}
}

export class ClaudeCodeHarness extends BaseAcpHarness {
  constructor(options = {}) {
    super(
      {
        id: "claude-code",
        name: "Claude Code",
        subscription: "Claude Pro / Max",
        login: "claude auth login",
        command: "npx",
        args: ["-y", "@agentclientprotocol/claude-agent-acp"],
        fallbacks: [{ command: "claude-agent-acp", args: [] }],
        models: [],
      },
      options,
    )
  }

  override resolveLaunchSpec(env = process.env) {
    if (this.commandOverride || this.command !== "npx" || this.spawnImpl !== spawn) {
      return super.resolveLaunchSpec(env)
    }
    const direct = resolveExecutableOnPath("claude-agent-acp", env)
    if (direct) {
      return {
        command: "claude-agent-acp",
        args: [],
        resolvedCommand: direct,
        installed: true,
      }
    }
    const npxBin = resolveExecutableOnPath("npx", env)
    const claudeBin = resolveExecutableOnPath("claude", env)
    return {
      command: this.command,
      args: this.args,
      resolvedCommand: npxBin,
      installed: Boolean(npxBin && claudeBin),
    }
  }

  override async readUsage(_workspaceDir: string, env: NodeJS.ProcessEnv, now: number) {
    const command = this.resolveBin("claude", env)
    if (!command) throw new UsageUnavailable("Install the claude command to see its limits.")
    const args = ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config"]
    const result = await runCommand(this.spawnImpl, command, args, env)
    if (!result.stdout.trim()) throw new Error(result.stderr.trim().split("\n")[0] || "Claude Code could not read its usage.")
    return parseClaudeUsage(result.stdout, now)
  }
}

export class AgyHarness extends BaseAcpHarness {
  constructor(options = {}) {
    super(
      {
        id: "agy",
        name: "Antigravity (AGY)",
        subscription: "Google AI Pro / Antigravity",
        login: "agy",
        command: "agy",
        args: ["acp"],
        fallbacks: [{ command: "antigravity-acp", args: [] }],
        models: [],
      },
      options,
    )
  }

  // Over ACP only: Google does not support apps running `agy -p` or `agy usage` themselves on personal plans.
  override async readUsage(workspaceDir: string, env: NodeJS.ProcessEnv, now: number): Promise<AgentReport> {
    const text = await this.readCommand("usage", workspaceDir, env).catch((error: unknown) => {
      if (error instanceof Error && /authentication required/i.test(error.message)) throw new Error("Not signed in. Run agy in a terminal to sign in.")
      throw error
    })
    const windows = parseUsageText(text, now)
    if (windows.length === 0) throw new UsageUnavailable("Antigravity reports no quota for this account.")
    return { windows, credits: null }
  }
}

export class CursorHarness extends BaseAcpHarness {
  constructor(options = {}) {
    super(
      {
        id: "cursor",
        name: "Cursor CLI",
        subscription: "Cursor Pro / Ultra / Teams",
        login: "agent login",
        command: "agent",
        args: ["acp"],
        fallbacks: [],
        models: [],
      },
      options,
    )
  }

  override async readUsage(): Promise<AgentReport> {
    throw new UsageUnavailable("Cursor's CLI does not report plan limits. See them at cursor.com/settings.")
  }
}

export class KiroHarness extends BaseAcpHarness {
  constructor(options = {}) {
    super(
      {
        id: "kiro",
        name: "AWS Kiro CLI",
        subscription: "AWS Kiro Pro / Pro+ / Power",
        login: "kiro-cli login",
        command: "kiro-cli",
        args: ["acp"],
        fallbacks: [],
        models: [],
      },
      options,
    )
  }

  override async readUsage(_workspaceDir: string, env: NodeJS.ProcessEnv, now: number) {
    const command = this.resolveLaunchSpec(env).resolvedCommand ?? this.command
    // Signed out, a chat would open a browser to sign in.
    const account = await runCommand(this.spawnImpl, command, ["whoami"], env)
    if (account.code !== 0 || /not logged in/i.test(account.stdout + account.stderr)) throw new Error("Not signed in. Run kiro-cli login.")
    // Newer versions may send a slash command to the model unless asked for v2; older ones lack the flag.
    const current = await runCommand(this.spawnImpl, command, ["chat", "--no-interactive", "--v2", "/usage"], env)
    const result = /unexpected argument '--v2'/.test(current.stderr)
      ? await runCommand(this.spawnImpl, command, ["chat", "--no-interactive", "/usage"], env)
      : current
    return parseKiroUsage(`${result.stdout}\n${result.stderr}`, now)
  }
}

export class JunieHarness extends BaseAcpHarness {
  constructor(options = {}) {
    super(
      {
        id: "junie",
        name: "JetBrains Junie",
        subscription: "JetBrains AI Pro / Ultimate",
        login: "junie",
        command: "junie",
        args: ["--acp", "true"],
        fallbacks: [],
        models: [],
      },
      options,
    )
  }

  override async readUsage(workspaceDir: string, env: NodeJS.ProcessEnv, now: number) {
    return parseJunieUsage(await this.readCommand("stats", workspaceDir, env), now)
  }
}

export function createDefaultHarnesses(options: HarnessOptions = {}) {
  const overrides = options.harnessOptions || {}
  return [
    new ClaudeCodeHarness({ ...options, ...(overrides["claude-code"] || {}) }),
    new AgyHarness({ ...options, ...(overrides.agy || {}) }),
    new CursorHarness({ ...options, ...(overrides.cursor || {}) }),
    new KiroHarness({ ...options, ...(overrides.kiro || {}) }),
    new JunieHarness({ ...options, ...(overrides.junie || {}) }),
  ]
}

function defaultConfigPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "acp-harnesses.json")
}

function defaultConfig(): HarnessConfig {
  return {
    enabled: {
      "claude-code": true,
      agy: true,
      cursor: true,
      kiro: true,
      junie: true,
    },
    browserMode: "core",
    optInTools: [],
    autoApprove: false,
  }
}

function normalizeConfig(raw) {
  const base = defaultConfig()
  if (!raw || typeof raw !== "object") return base
  if (raw.enabled && typeof raw.enabled === "object") {
    for (const id of EXTERNAL_HARNESS_IDS) {
      if (typeof raw.enabled[id] === "boolean") {
        base.enabled[id] = raw.enabled[id]
      }
    }
  }
  if (raw.browserMode === "core" || raw.browserMode === "all") {
    base.browserMode = raw.browserMode
  }
  if (raw.autoApprove === true) base.autoApprove = true
  if (Array.isArray(raw.optInTools)) {
    base.optInTools = raw.optInTools.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
  }
  return base
}

/**
 * Main plugin controller managing all 5 harnesses, persistent config, active prompt runs,
 * pending permission requests, and the in-process loopback MCP tool proxy.
 */
export function createAcpHarnessesController(options: ControllerOptions = {}) {
  const configPath = options.configPath || defaultConfigPath()
  const defaultWorkspaceDir = options.defaultWorkspaceDir || process.cwd()
  const env = options.env || process.env
  const harnessesList = options.harnesses || createDefaultHarnesses(options)
  const harnessMap = new Map(harnessesList.map((h) => [h.id, h]))

  const now = options.now ?? Date.now
  const usageCache = options.usageCache ?? sharedUsage
  let config = loadConfig()
  const runs = new Map<string, RunState>()
  const pendingPermissions = new Map<string, { requestId: string; runId: string; resolve: (result: unknown) => void }>()
  const proxies = new Set<LoopbackMcpProxy>()

  function loadConfig() {
    try {
      const raw = fs.readFileSync(configPath, "utf8")
      return normalizeConfig(JSON.parse(raw))
    } catch {
      return defaultConfig()
    }
  }

  function saveConfig(next) {
    config = normalizeConfig(next)
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true })
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8")
    } catch {
      // Non-fatal if filesystem is read-only.
    }
    return config
  }

  function listHarnesses() {
    return harnessesList.map((h) => ({
      ...h.info(env),
      enabled: config.enabled[h.id] !== false,
    }))
  }

  function listModels() {
    const out: ReturnType<BaseAcpHarness["listVirtualModels"]> = []
    for (const h of harnessesList) {
      if (config.enabled[h.id] === false) continue
      const launch = h.resolveLaunchSpec(env)
      if (!launch.installed || h.models.length === 0) continue
      out.push(...h.listVirtualModels())
    }
    return out
  }

  function getStatus() {
    const harnesses = listHarnesses()
    const activeProcesses: { key: string; harnessId: string; workspaceDir: string; acpSessionId: string | null; pendingRebindCwd: string | null; closed: boolean }[] = []
    for (const h of harnessesList) {
      for (const [key, conn] of h.pool.entries()) {
        activeProcesses.push({
          key,
          harnessId: h.id,
          workspaceDir: conn.workspaceDir,
          acpSessionId: conn.acpSessionId,
          pendingRebindCwd: conn.pendingRebindCwd,
          closed: conn.closed,
        })
      }
    }
    return {
      ok: true,
      version: VERSION,
      config,
      harnesses,
      activeProcesses,
    }
  }

  function setConfig(input: Record<string, unknown> = {}) {
    // Another directory's instance may have saved since.
    config = loadConfig()
    const merged = {
      enabled: { ...config.enabled, ...(input.enabled && typeof input.enabled === "object" ? input.enabled : {}) },
      browserMode: input.browserMode !== undefined ? input.browserMode : config.browserMode,
      optInTools: input.optInTools !== undefined ? input.optInTools : config.optInTools,
      autoApprove: input.autoApprove !== undefined ? input.autoApprove : config.autoApprove,
    }
    if (typeof input.harnessId === "string" && typeof input.enabled === "boolean") {
      merged.enabled[input.harnessId] = input.enabled
    }
    saveConfig(merged)
    for (const proxy of proxies) {
      proxy.browserMode = config.browserMode
      proxy.optInTools = Array.isArray(config.optInTools) ? [...config.optInTools] : []
    }
    return {
      ok: true,
      config,
      harnesses: listHarnesses(),
    }
  }

  function resolveHarnessAndModel(input: Record<string, unknown> = {}) {
    let harnessId = typeof input.harnessId === "string" ? input.harnessId.trim() : ""
    let modelId = typeof input.model === "string" ? input.model.trim() : ""
    if (!harnessId && modelId.includes("/")) {
      const idx = modelId.indexOf("/")
      harnessId = modelId.slice(0, idx)
      modelId = modelId.slice(idx + 1)
    } else if (harnessId && modelId.startsWith(`${harnessId}/`)) {
      modelId = modelId.slice(harnessId.length + 1)
    }
    const harness = harnessMap.get(harnessId)
    if (!harness) {
      throw new Error(`Unknown ACP harness '${harnessId || "(empty)"}'.`)
    }
    if (config.enabled[harness.id] === false) {
      throw new Error(`ACP harness '${harness.name}' is disabled in settings.`)
    }
    return { harness, modelId }
  }

  async function prompt(input: Record<string, unknown> = {}) {
    const { harness, modelId } = resolveHarnessAndModel(input)
    const workspaceDir = path.resolve(typeof input.workspaceDir === "string" ? input.workspaceDir : typeof input.directory === "string" ? input.directory : defaultWorkspaceDir)
    const runId = `acp_run_${crypto.randomBytes(8).toString("hex")}`
    const sessionID = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : `acp_sess_${crypto.randomBytes(6).toString("hex")}`

    const conn = await harness.acquireProcess(workspaceDir, env, typeof input.sessionID === "string" ? input.sessionID : "")
    const capabilities = await conn.ensureInitialized()

    let proxy = conn.mcpProxy
    if (!proxy || !proxy.server) {
      proxy = new LoopbackMcpProxy({
        listTools: options.listTools,
        browserMode: config.browserMode,
        desktopAttached: input.desktopAttached !== false,
        optInTools: config.optInTools,
        invokeTool: options.invokeTool,
        onSessionMove: (nextCwd) => conn.markRebindCwd(nextCwd),
      })
      await proxy.start()
      conn.mcpProxy = proxy
      proxies.add(proxy)
    } else {
      proxy.browserMode = config.browserMode
      proxy.desktopAttached = input.desktopAttached !== false
      proxy.optInTools = Array.isArray(config.optInTools) ? [...config.optInTools] : []
    }

    proxy.turn = typeof input.sessionID === "string" ? { sessionID: input.sessionID } : {}

    const runState: RunState = {
      runId,
      sessionID,
      harnessId: harness.id,
      modelId,
      workspaceDir,
      status: "running",
      events: [],
      cursor: 0,
      error: null,
      conn,
      proxy,
      transformer: null,
    }

    const transformer = new RealtimeSessionTransformer({
      sessionID,
      coalesceMs: typeof options.coalesceMs === "number" ? options.coalesceMs : DELTA_COALESCE_MS,
      onEvent: (ev) => {
        runState.events.push(ev)
        if (typeof options.onEvent === "function") {
          options.onEvent(ev)
        }
      },
    })
    runState.transformer = transformer
    runs.set(runId, runState)

    const onUpdate = (params) => {
      const ops = harness.normalizeUpdate(params)
      if (ops.length > 0) {
        transformer.applyOps(ops)
      }
    }
    conn.updateListeners.add(onUpdate)

    conn.permissionHandler = (permParams) => {
      if (input.autoApprovePermissions === true) {
        return Promise.resolve(permissionOutcome(permParams, true))
      }
      return new Promise((resolve) => {
        const requestId = `perm_${crypto.randomBytes(6).toString("hex")}`
        pendingPermissions.set(requestId, { requestId, runId, resolve })
        runState.events.push({
          type: "permission.requested",
          sessionID,
          runId,
          requestId,
          params: permParams,
        })
      })
    }

    const mcpEntry = proxy.buildAcpMcpServerEntry(capabilities?.mcpCapabilities)
    const executePromise = conn
      .sendPrompt({
        prompt: input.prompt ?? "",
        model: modelId || undefined,
        mcpServers: [mcpEntry],
      })
      .then((res) => {
        transformer.applyOp({ op: "turn_end", stopReason: res?.stopReason || "end_turn" })
        runState.status = "completed"
        return res
      })
      .catch((error) => {
        const err = explainFailure(harness, error)
        runState.status = "error"
        runState.error = err instanceof Error ? err.message : String(err)
        runState.events.push({
          type: "turn.error",
          sessionID,
          runId,
          error: runState.error,
        })
      })
      .finally(async () => {
        conn.updateListeners.delete(onUpdate)
        transformer.dispose()
      })

    if (input.wait === true) {
      await executePromise
    }

    return {
      ok: true,
      runId,
      sessionID,
      harnessId: harness.id,
      modelId,
      status: runState.status,
      parts: transformer.snapshotParts(),
      events: input.wait === true ? runState.events : undefined,
      error: runState.error,
    }
  }

  function poll(input: Record<string, unknown> = {}) {
    const run = runs.get(typeof input.runId === "string" ? input.runId : "")
    if (!run) {
      throw new Error(`Unknown ACP run '${input.runId || ""}'.`)
    }
    const since = typeof input.cursor === "number" && input.cursor >= 0 ? input.cursor : 0
    const slice = run.events.slice(since)
    return {
      ok: true,
      runId: run.runId,
      status: run.status,
      cursor: run.events.length,
      events: slice,
      parts: run.transformer?.snapshotParts() ?? [],
      error: run.error,
    }
  }

  function cancel(input: Record<string, unknown> = {}) {
    const run = runs.get(typeof input.runId === "string" ? input.runId : "")
    if (!run) {
      return { ok: false, error: `Unknown ACP run '${input.runId || ""}'.` }
    }
    run.conn.cancel()
    return { ok: true, runId: run.runId }
  }

  function permission(input: Record<string, unknown> = {}) {
    const requestId = typeof input.requestId === "string" ? input.requestId : ""
    const pending = pendingPermissions.get(requestId)
    if (!pending) {
      return { ok: false, error: `Unknown permission request '${requestId}'.` }
    }
    pendingPermissions.delete(requestId)
    const outcome = input.optionId
      ? { outcome: "selected", optionId: input.optionId }
      : input.allow === true
        ? { outcome: "selected", optionId: "allow_once" }
        : { outcome: "cancelled" }
    pending.resolve({ outcome })
    return { ok: true, requestId, outcome }
  }

  /**
   * The plan limits of the installed, enabled agents. Agents are asked only with `refresh`, for a person looking at
   * the numbers, and not again within minutes of an answer; without it this returns the last answers.
   */
  async function usage(input: Record<string, unknown> = {}) {
    const agents = harnessesList.filter((h) => config.enabled[h.id] !== false && h.resolveLaunchSpec(env).installed)
    const readings = await Promise.all(
      agents.map(async (h) => {
        const last = usageCache.get(h.id)
        const at = now()
        if (input.refresh !== true || (last?.status.kind === "ready" && at - last.fetchedAtMs < USAGE_FRESH_MS)) return last
        const about = { id: h.id, name: h.name, subscription: h.subscription, fetchedAtMs: at }
        const reading = await h.readUsage(defaultWorkspaceDir, env, at).then(
          (report): AgentUsage => ({ ...about, ...report, status: { kind: "ready" } }),
          (error: unknown): AgentUsage => {
            const message = error instanceof Error ? error.message : String(error)
            const status: AgentUsageStatus = error instanceof UsageUnavailable ? { kind: "unsupported", reason: message } : { kind: "error", message }
            return { ...about, windows: [], credits: null, status }
          },
        )
        usageCache.set(h.id, reading)
        return reading
      }),
    )
    return { agents: readings.filter((item) => item !== undefined) }
  }

  async function stopAll() {
    for (const [, p] of pendingPermissions) {
      p.resolve({ outcome: { outcome: "cancelled" } })
    }
    pendingPermissions.clear()
    await Promise.all([...proxies].map((pr) => pr.close()))
    proxies.clear()
    await Promise.all(harnessesList.map((h) => h.stopAll()))
    return { ok: true }
  }

  return {
    invokeTool: options.invokeTool,
    listTools: options.listTools,
    /** The next prompt each session's agent predicts. */
    suggestions: new Map<string, string>(),
    /** The OpenCode sessions whose reply an agent is writing right now. */
    turns: new Set<string>(),
    askPermission: options.askPermission,
    getStatus,
    listHarnesses,
    listModels,
    getConfig: () => ({ ok: true, config }),
    /** Read anew each time, so turning it off counts at once in every directory's instance. */
    autoApproves: () => loadConfig().autoApprove,
    setConfig,
    prompt,
    poll,
    cancel,
    permission,
    usage,
    stopAll,
    harnesses: harnessMap,
  }
}

function extractMessageText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === "string") {
      if (part.trim()) parts.push(part)
      continue
    }
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      parts.push(part.text)
    } else if (part.type === "tool-call") {
      const argsPreview =
        typeof part.input === "string"
          ? part.input.slice(0, 200)
          : part.input && typeof part.input === "object"
            ? JSON.stringify(part.input).slice(0, 200)
            : ""
      parts.push(`[Tool call: ${part.toolName || "tool"}${argsPreview ? ` ${argsPreview}` : ""}]`)
    } else if (part.type === "tool-result") {
      const out =
        typeof part.output === "string"
          ? part.output
          : part.output && typeof part.output === "object"
            ? typeof part.output.value === "string"
              ? part.output.value
              : JSON.stringify(part.output.value ?? part.output)
            : ""
      if (out) parts.push(`[Tool result (${part.toolName || "tool"}): ${out.slice(0, 300)}]`)
    } else if (typeof part.text === "string" && part.text.trim()) {
      parts.push(part.text)
    }
  }
  return parts.join("\n")
}

function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== "user") continue
    return extractMessageText(msg.content)
  }
  return ""
}

const MAX_REPLAY_HISTORY_CHARS = 32 * 1024

/**
 * Builds the prompt text for an ACP `session/prompt` call while keeping conversation
 * context intact across server restarts, idle process reaps, model switches, and
 * multi-session workspaces:
 * - If `conn` is already synced to this exact conversation, sends only the latest user turn.
 * - If `conn` is fresh (or switched to a different conversation), resets `conn.acpSessionId`
 *   on conversation switch and prepends a compact `<conversation_history>` of prior turns.
 */
export function buildAcpPromptForConnection(messages, conn) {
  if (!Array.isArray(messages) || messages.length === 0) return ""
  const nonSystem = messages.filter((m) => m && m.role !== "system")
  let lastUserIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
    if (nonSystem[i].role === "user") {
      lastUserIdx = i
      break
    }
  }
  const lastUserText = lastUserIdx >= 0 ? extractMessageText(nonSystem[lastUserIdx].content) : extractLastUserText(messages)
  const firstUser = nonSystem.find((m) => m.role === "user")
  const firstUserText = firstUser ? extractMessageText(firstUser.content) : ""
  const fingerprint = firstUserText
    ? crypto.createHash("sha256").update(firstUserText).digest("hex").slice(0, 16)
    : null

  if (
    conn &&
    fingerprint &&
    conn.conversationFingerprint === fingerprint &&
    typeof conn.syncedMessageCount === "number" &&
    conn.syncedMessageCount > 0 &&
    nonSystem.length >= conn.syncedMessageCount
  ) {
    conn.syncedMessageCount = nonSystem.length + 1
    return lastUserText
  }

  // Agents only recognise a slash command at the start of the prompt, so replayed history can't go in front of it. The
  // connection stays unsynced, and the next ordinary message replays the history.
  const slash = /^\/\S/.test(lastUserText) && lastUserIdx > 0

  if (conn) {
    if (conn.conversationFingerprint && conn.conversationFingerprint !== fingerprint) {
      conn.resetConversation()
    }
    conn.conversationFingerprint = slash ? null : fingerprint
    conn.syncedMessageCount = slash ? 0 : nonSystem.length + 1
  }

  if (lastUserIdx <= 0 || slash) return lastUserText

  const prior = nonSystem.slice(0, lastUserIdx)
  const rendered: string[] = []
  let totalChars = 0
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const msg = prior[i]
    const body = extractMessageText(msg.content).trim()
    if (!body) continue
    const roleLabel = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool"
    const entry = `${roleLabel}: ${body}`
    if (totalChars + entry.length > MAX_REPLAY_HISTORY_CHARS && rendered.length > 0) break
    rendered.push(entry)
    totalChars += entry.length + 2
  }
  rendered.reverse()
  if (rendered.length === 0) return lastUserText

  return [
    "<conversation_history>",
    "Prior messages from this conversation (replayed because the harness session reconnected or switched):",
    "",
    rendered.join("\n\n"),
    "</conversation_history>",
    "",
    lastUserText,
  ].join("\n")
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return undefined
}

function extractToolError(update: unknown) {
  return firstString(field(update, "error"), field(update, "error", "message"), field(update, "message"), field(update, "rawOutput"))
    || extractChunkText(field(update, "content"))
}

function firstNumber(...values) {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

function shortAgyTaskId(taskId) {
  if (typeof taskId !== "string") return ""
  const trimmed = taskId.trim()
  if (!trimmed) return ""
  const slash = trimmed.lastIndexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

function isBackgroundRunCommand(rawIn) {
  if (!rawIn || typeof rawIn !== "object") return false
  if (rawIn.background === true || rawIn.run_in_background === true) return true
  if (rawIn.IsDaemon === true || rawIn.isDaemon === true || rawIn.is_daemon === true) return true
  if (rawIn.Blocking === false || rawIn.blocking === false) return true
  const rawWait = rawIn.WaitMsBeforeAsync ?? rawIn.waitMsBeforeAsync ?? rawIn.wait_ms_before_async
  if (typeof rawWait === "number") return Number.isFinite(rawWait) && rawWait <= 2000
  if (typeof rawWait === "string" && rawWait.trim() !== "") {
    const parsed = Number(rawWait)
    return Number.isFinite(parsed) && parsed <= 2000
  }
  return false
}

/**
 * Normalizes an ACP `tool_call` / `tool_call_update` payload into OpenCode's canonical
 * tool name and input object so OpenCode Desktop/TUI renders native Shell (foreground +
 * background events), Wait, Cancel, Subagent, TodoWrite, Read, Edit, Write, Glob, Grep,
 * WebSearch, and WebFetch cards.
 */
export function normalizeAcpToolCall(value: unknown = {}, taskMap: Map<string, string> | null = null) {
  const update = object(value)
  const rawName = String(update.name || "").trim().toLowerCase()
  const kind = String(update.kind || "").trim().toLowerCase()
  const title = typeof update.title === "string" ? update.title.trim() : ""
  const rawIn =
    update.rawInput && typeof update.rawInput === "object"
      ? object(update.rawInput)
      : update.args && typeof update.args === "object"
        ? object(update.args)
        : update.input && typeof update.input === "object"
          ? object(update.input)
          : {}
  const locPath = field(array(update.locations)[0], "path")

  if (
    kind === "execute" ||
    rawName === "run_command" ||
    rawName === "shell" ||
    rawName === "bash" ||
    rawName === "exec" ||
    rawName === "terminal" ||
    rawName === "execute_command"
  ) {
    const command = firstString(rawIn.CommandLine, rawIn.command, rawIn.cmd, rawIn.script, title) || ""
    const description = firstString(rawIn.toolSummary, rawIn.description, title, command)
    const background = isBackgroundRunCommand(rawIn)
    return {
      toolName: "shell",
      input: {
        command,
        ...(description ? { description } : {}),
        ...(background ? { background: true } : {}),
      },
    }
  }

  if (rawName === "manage_task" || rawName === "command_status" || rawName === "send_command_input") {
    const action = String(
      rawIn.Action ||
        rawIn.action ||
        (rawName === "command_status" ? "status" : rawName === "send_command_input" ? "send_input" : "status"),
    )
      .trim()
      .toLowerCase()
    const rawTaskId = firstString(rawIn.TaskId, rawIn.taskId, rawIn.CommandId, rawIn.commandId, rawIn.id) || ""
    const shortId = shortAgyTaskId(rawTaskId) || "background-task"
    const knownCmd =
      (taskMap && (taskMap.get(rawTaskId) || taskMap.get(shortId))) || undefined

    if (action === "kill" || action === "cancel" || action === "stop") {
      return {
        toolName: "cancel",
        input: {
          ids: [shortId],
          ...(knownCmd ? { description: `Stop ${knownCmd}` } : {}),
        },
      }
    }
    if (action === "status" || action === "list" || action === "wait") {
      return {
        toolName: "wait",
        input: knownCmd
          ? { task: shortId, command: knownCmd }
          : rawTaskId
            ? { task: shortId }
            : {},
      }
    }
    if (action === "send_input") {
      const inputStr = firstString(rawIn.Input, rawIn.input) || ""
      return {
        toolName: "shell",
        input: {
          command: inputStr || `send_input ${shortId}`,
          description: knownCmd ? `Send input to ${knownCmd}` : `Send input to ${shortId}`,
          background: true,
        },
      }
    }
  }

  if (rawName === "update_steps") {
    const steps = Array.isArray(rawIn.steps) ? rawIn.steps : []
    return {
      toolName: "todowrite",
      input: {
        todos: steps.map((s, idx) => ({
          id: String(idx + 1),
          content: String(s?.title || s?.content || ""),
          status:
            s?.status === "done"
              ? "completed"
              : s?.status === "in_progress"
                ? "in_progress"
                : s?.status === "skipped" || s?.status === "failed"
                  ? "cancelled"
                  : "pending",
          priority: "medium",
        })),
      },
    }
  }

  if (rawName === "invoke_subagent" || rawName === "subagent" || rawName === "task") {
    const description = firstString(rawIn.Role, rawIn.description, title, rawIn.Prompt) || "Subagent"
    const prompt = firstString(rawIn.Prompt, rawIn.prompt) || ""
    const subagentType = firstString(rawIn.TypeName, rawIn.subagent_type, rawIn.agent) || "general"
    return {
      toolName: "subagent",
      input: {
        description,
        ...(prompt ? { prompt } : {}),
        subagent_type: subagentType,
      },
    }
  }

  if (rawName === "schedule") {
    const secs = firstNumber(rawIn.DurationSeconds, rawIn.durationSeconds)
    const cron = firstString(rawIn.CronExpression, rawIn.cronExpression)
    return {
      toolName: "wait",
      input: {
        ...(secs !== undefined ? { durationSeconds: secs } : {}),
        ...(cron ? { cron } : {}),
        ...(rawIn.Prompt ? { prompt: String(rawIn.Prompt) } : {}),
      },
    }
  }

  if (
    kind === "read" ||
    rawName === "read_file" ||
    rawName === "read" ||
    rawName === "view_file" ||
    rawName === "view_file_outline"
  ) {
    const filePath = firstString(rawIn.Path, rawIn.path, rawIn.filePath, rawIn.file_path, rawIn.AbsolutePath, locPath, title) || ""
    const offset = firstNumber(rawIn.StartLine, rawIn.offset, rawIn.start_line)
    const endLine = firstNumber(rawIn.EndLine, rawIn.end_line)
    const limit =
      firstNumber(rawIn.limit, rawIn.max_lines) ??
      (offset !== undefined && endLine !== undefined && endLine >= offset ? endLine - offset + 1 : undefined)
    return {
      toolName: "read",
      input: {
        path: filePath,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    }
  }

  if (
    rawName === "write_file" ||
    rawName === "write" ||
    rawName === "write_to_file" ||
    rawName === "create_file"
  ) {
    const filePath = firstString(rawIn.Path, rawIn.path, rawIn.filePath, rawIn.file_path, rawIn.TargetFile, locPath, title) || ""
    const content = typeof rawIn.Content === "string"
      ? rawIn.Content
      : typeof rawIn.CodeContent === "string"
        ? rawIn.CodeContent
        : typeof rawIn.content === "string"
          ? rawIn.content
          : ""
    return {
      toolName: "write",
      input: { path: filePath, content },
    }
  }

  if (
    kind === "edit" ||
    rawName === "edit_file" ||
    rawName === "edit" ||
    rawName === "replace_file_content" ||
    rawName === "multi_replace_file_content" ||
    rawName === "patch"
  ) {
    const filePath = firstString(rawIn.Path, rawIn.path, rawIn.filePath, rawIn.file_path, rawIn.TargetFile, locPath, title) || ""
    const oldString = firstString(rawIn.Target, rawIn.TargetContent, rawIn.oldString, rawIn.old_string) || ""
    const newString = firstString(rawIn.Replacement, rawIn.ReplacementContent, rawIn.newString, rawIn.new_string) || ""
    return {
      toolName: "edit",
      input: {
        path: filePath,
        ...(oldString ? { oldString } : {}),
        ...(newString ? { newString } : {}),
      },
    }
  }

  if (rawName === "glob" || rawName === "find_by_name" || rawName === "list_dir") {
    const pattern = firstString(rawIn.Pattern, rawIn.pattern, rawIn.glob, title) || "*"
    const dir = firstString(rawIn.Path, rawIn.path, rawIn.SearchDirectory, rawIn.DirectoryPath, locPath)
    return {
      toolName: "glob",
      input: {
        pattern,
        ...(dir ? { path: dir } : {}),
      },
    }
  }

  if (kind === "search" || rawName === "grep" || rawName === "grep_search" || rawName === "ripgrep") {
    const pattern = firstString(rawIn.Query, rawIn.pattern, rawIn.query, title) || ""
    const dir = firstString(rawIn.Path, rawIn.path, rawIn.SearchPath, locPath)
    return {
      toolName: "grep",
      input: {
        pattern,
        ...(dir ? { path: dir } : {}),
      },
    }
  }

  if (rawName === "search_web" || rawName === "websearch" || rawName === "web_search") {
    const query = firstString(rawIn.query, rawIn.Query, title) || ""
    return {
      toolName: "websearch",
      input: { query },
    }
  }

  if (kind === "fetch" || rawName === "webfetch" || rawName === "read_url_content" || rawName === "fetch") {
    const url = firstString(rawIn.url, rawIn.Url, rawIn.URL, title) || ""
    return {
      toolName: "webfetch",
      input: { url },
    }
  }

  const fallbackName = rawName.replace(/[^a-z0-9_.-]/g, "_") || kind || "tool"
  return {
    toolName: fallbackName,
    input: rawIn && typeof rawIn === "object" && !Array.isArray(rawIn) ? rawIn : { value: rawIn },
  }
}

/** What a tool returned, as the text its card shows. */
function formatAcpToolResult(toolName, update, tracked: TrackedTool | null = null) {
  const rawOut = update?.rawOutput
  const text = toolOutputText(extractToolOutput(update)).replace(/\r\n/g, "\n")
  if (toolName === "shell") {
    const exitCode = rawOut?.exit_code ?? rawOut?.exitCode
    const notice = typeof exitCode === "number" && exitCode !== 0 ? `Command exited with code ${exitCode}.` : ""
    return [text, notice].filter((part) => part !== "").join("\n\n") || "(no output)"
  }
  if (text) return text
  if (toolName === "cancel") {
    const ids = Array.isArray(tracked?.input?.ids) ? tracked.input.ids : []
    return ids.length > 0 ? `Cancelled ${ids.join(", ")}.` : "Cancelled background task."
  }
  if (toolName === "wait") return `Checked ${tracked?.input?.command || tracked?.input?.task || "background task"}.`
  return "Done."
}

function toolOutputText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(toolOutputText).filter((part) => part !== "").join("\n")
  const known = firstString(field(value, "text"), field(value, "output"), field(value, "tool_name"))
  if (known !== undefined) return known
  // A command that printed nothing still reports its exit code, which is shown on its own.
  if (field(value, "output") === "") return ""
  return JSON.stringify(value, null, 2)
}

/** OpenCode shows a bare value as JSON, quotes and all, so results are marked as text. */
function textResult(value: string) {
  return { type: "text", value }
}

function toAiSdkUsage(u) {
  const inputTotal = typeof u?.inputTokens === "number" ? u.inputTokens : undefined
  const cacheRead = typeof u?.cachedReadTokens === "number" ? u.cachedReadTokens : 0
  const cacheWrite = typeof u?.cachedWriteTokens === "number" ? u.cachedWriteTokens : 0
  const noCache =
    inputTotal !== undefined ? Math.max(0, inputTotal - cacheRead - cacheWrite) : undefined
  const outputTotal = typeof u?.outputTokens === "number" ? u.outputTokens : undefined
  const reasoning = typeof u?.thoughtTokens === "number" ? u.thoughtTokens : undefined
  const text =
    outputTotal !== undefined && reasoning !== undefined
      ? Math.max(0, outputTotal - reasoning)
      : outputTotal
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

/**
 * Native OpenCode AI SDK v3 LanguageModel backed directly by an external ACP harness.
 * Emits native `reasoning-*`, `text-*`, and `providerExecuted: true` `tool-call`/`tool-result`
 * stream parts so OpenCode Desktop/TUI renders full native Thinking blocks, Shell/Read/Edit
 * tool cards, real token usage, and cancellation without executing any OpenCode tools.
 */
/**
 * The model choice in an ACP session's `configOptions`, which replaced `models` in newer agents. Options come as a
 * flat list or in named groups.
 */
export function modelConfigOption(configOptions: unknown) {
  const option = array(configOptions).map(object).find((item) => item.category === "model" || item.id === "model")
  if (typeof option?.id !== "string") return undefined
  const models = array(option.options)
    .map(object)
    .flatMap((item) => (Array.isArray(item.options) ? item.options.map(object) : [item]))
    .filter((item) => typeof item.value === "string")
    .map((item) => ({ modelId: item.value, name: item.name }))
  return { id: option.id, current: typeof option.currentValue === "string" ? option.currentValue : null, models }
}

const INPUT_SETTLE_MS = 700
const COMMANDS_WAIT_MS = 5000
const SUGGESTION_WAIT_MS = 8000

function hasToolInput(update: Record<string, unknown>) {
  return Object.keys(object(update.rawInput ?? update.args ?? update.input)).length > 0
}

/** Folds a tool update into the earlier ones: later updates leave out what hasn't changed, such as the tool's name. */
function mergeToolUpdate(previous: Record<string, unknown> | undefined, next: unknown): Record<string, unknown> {
  const update = object(next)
  if (!previous) return update
  const present = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined && value !== null))
  return { ...previous, ...present, ...(hasToolInput(update) ? {} : { rawInput: previous.rawInput }) }
}

/** Set by core on every request a session makes. */
const SESSION_HEADER = "x-opencode-session-id"
/** Set by this plugin: why the session made the request. */
const KIND_HEADER = "x-opencode-acp-kind"

/**
 * A title from the first message, for sessions on an external agent. Asking the agent would run a second turn in its
 * live conversation at the same time as the first. Undefined when the request isn't for a first message.
 */
export function titleFromRequest(text: string) {
  const message = /<message>\n([\s\S]*)\n<\/message>/.exec(text)?.[1]
  const line = message?.split("\n").find((item) => item.trim() !== "")?.trim().replace(/\s+/g, " ")
  if (!line) return undefined
  return line.length <= 60 ? line : `${line.slice(0, 57).trimEnd()}...`
}

/**
 * Answers an ACP `session/request_permission`. An approval picks a one-time option when there is one, and never
 * falls back to an option that isn't an allow. A refusal picks a one-time reject option, or cancels.
 */
export function permissionOutcome(params: unknown, allowed: boolean) {
  const options = array(field(params, "options")).map(object)
  const prefix = allowed ? "allow" : "reject"
  const once = options.find((option) => option.kind === `${prefix}_once` || option.optionId === `${prefix}_once`)
  const option = once ?? (allowed ? options.find((option) => option.kind === "allow_always") : undefined)
  if (typeof option?.optionId !== "string") return { outcome: { outcome: "cancelled" } }
  return { outcome: { outcome: "selected", optionId: option.optionId } }
}

/** Names an agent's request the way OpenCode's own tools do, so existing deny rules match it. */
export function describePermission(params: unknown, workspaceDir: string) {
  const call = object(field(params, "toolCall"))
  const { toolName, input } = normalizeAcpToolCall(call)
  const values: Record<string, unknown> = input
  const action = toolName === "write" ? "edit" : toolName
  const paths = action === "edit" || action === "read"
  const named = paths
    ? [values.path, ...array(call.locations).map((location) => field(location, "path"))]
    : [values.command ?? values.url ?? values.query ?? values.pattern ?? call.title]
  const resources = named
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .map((value) => (paths ? permissionPath(value, workspaceDir) : value))
  return {
    action,
    resources: resources.length > 0 ? [...new Set(resources)] : ["*"],
    metadata: { ...values, ...(typeof call.title === "string" ? { title: call.title } : {}) },
  }
}

/** Relative inside the workspace and absolute outside it, like the resources of OpenCode's file tools. */
function permissionPath(value: string, workspaceDir: string) {
  const absolute = path.resolve(workspaceDir, value)
  const relative = path.relative(workspaceDir, absolute)
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  return (outside ? absolute : relative || ".").replaceAll("\\", "/")
}

export class AcpLanguageModel implements LanguageModelV3 {
  specificationVersion: "v3"
  provider: string
  modelId: string
  supportedUrls: Record<string, RegExp[]>
  controller: ReturnType<typeof createAcpHarnessesController>
  workspaceDir?: string

  constructor({ harnessId, modelId, controller, workspaceDir }: { harnessId: string; modelId: string; controller: ReturnType<typeof createAcpHarnessesController>; workspaceDir?: string }) {
    this.specificationVersion = "v3"
    this.provider = harnessId
    this.modelId = modelId
    this.supportedUrls = {}
    this.controller = controller
    this.workspaceDir = workspaceDir
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options)
    const reader = stream.getReader()
    const content: LanguageModelV3GenerateResult["content"] = []
    let textBuf = ""
    let reasoningBuf = ""
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "end_turn" }
    let usage = toAiSdkUsage(null)
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      if (value.type === "error") throw value.error
      if (value.type === "text-delta") textBuf += value.delta || ""
      else if (value.type === "reasoning-delta") reasoningBuf += value.delta || ""
      else if (value.type === "finish") {
        finishReason = value.finishReason || finishReason
        usage = value.usage || usage
      }
    }
    if (reasoningBuf) content.push({ type: "reasoning", text: reasoningBuf })
    if (textBuf) content.push({ type: "text", text: textBuf })
    return { content, finishReason, usage, warnings: [] }
  }

  async doStream(options: Partial<LanguageModelV3CallOptions> = {}): Promise<LanguageModelV3StreamResult> {
    const harness = this.controller.harnesses.get(this.provider)
    if (!harness) {
      throw new Error(`Unknown ACP harness '${this.provider}'.`)
    }
    const cfg = this.controller.getConfig().config
    if (cfg.enabled?.[harness.id] === false) {
      throw new Error(`ACP harness '${harness.name}' is disabled in settings.`)
    }

    const workspaceDir = path.resolve(this.workspaceDir || process.cwd())
    const kind = options.headers?.[KIND_HEADER] ?? "primary"
    const chatID = options.headers?.[SESSION_HEADER] ?? ""
    // A compaction sums up the chat, so it goes to the agent that has it. Other requests must not disturb the chat.
    const inChat = kind === "primary" || kind === "compaction"
    const conn = await harness.acquireProcess(workspaceDir, process.env, inChat ? chatID : `${chatID}::${kind}`)
    if (!inChat) conn.resetConversation()
    const capabilities = await conn.ensureInitialized().catch((error) => {
      throw explainFailure(harness, error)
    })
    const promptText = buildAcpPromptForConnection(options.prompt, conn)

    let proxy = conn.mcpProxy
    if (!proxy || !proxy.server) {
      proxy = new LoopbackMcpProxy({
        listTools: this.controller.listTools,
        browserMode: cfg.browserMode,
        desktopAttached: true,
        optInTools: Array.isArray(cfg.optInTools) ? cfg.optInTools : [],
        invokeTool: this.controller.invokeTool,
      })
      await proxy.start()
      conn.mcpProxy = proxy
    } else {
      proxy.browserMode = cfg.browserMode
      proxy.desktopAttached = true
      proxy.optInTools = Array.isArray(cfg.optInTools) ? [...cfg.optInTools] : []
    }

    const modelId = this.modelId
    // Titles and compactions carry the session too, but nobody is waiting on them to approve or use tools.
    const primary = kind === "primary"
    const sessionID = primary ? options.headers?.[SESSION_HEADER] : undefined
    proxy.turn = { sessionID, signal: options.abortSignal }
    if (sessionID) {
      this.controller.turns.add(sessionID)
      const suggestions = this.controller.suggestions
      suggestions.delete(sessionID)
      conn.onSuggestion = (text) => {
        if (text) suggestions.set(sessionID, text)
        else suggestions.delete(sessionID)
      }
    }
    let cancelled = false
    // Once the chat moves, this reply ends, and the chat goes on in the new directory's own plugin instance and process.
    let moving = false
    let ended = false
    proxy.onSessionMove = () => {
      moving = true
    }
    let fragmentSeq = 0
    let activeTextId: string | null = null
    let activeReasoningId: string | null = null
    const openTools = new Map<string, TrackedTool>()
    if (!conn.bgTaskCommands) conn.bgTaskCommands = new Map()
    let latestUsage: Record<string, unknown> | null = null

    const abortHandler = () => {
      cancelled = true
      conn.cancel()
    }
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        abortHandler()
      } else {
        options.abortSignal.addEventListener("abort", abortHandler, { once: true })
      }
    }

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (streamCtrl) => {
        const safeEnqueue = (part: LanguageModelV3StreamPart) => {
          if (cancelled) return
          try {
            streamCtrl.enqueue(part)
          } catch {
            cancelled = true
          }
        }
        const closeText = () => {
          if (!activeTextId) return
          safeEnqueue({ type: "text-end", id: activeTextId })
          activeTextId = null
        }
        const closeReasoning = () => {
          if (!activeReasoningId) return
          safeEnqueue({ type: "reasoning-end", id: activeReasoningId })
          activeReasoningId = null
        }
        // When an ACP harness (like `agy acp`) transitions a `run_command` to a background
        // task after `WaitMsBeforeAsync`, it moves straight to the next model step (usage_update,
        // thought, message, or another tool call) without sending `status: "completed"` for the
        // shell call. Settle any still-open shell calls immediately so OpenCode clears
        // "Waiting for shell" instead of staying stuck on a backgrounded process.
        const settleBackgroundedShells = (exceptToolCallId: string | null = null, onlyMarkedBackground = false) => {
          // Only Antigravity goes quiet about a backgrounded shell. Others run tools in parallel and report each end.
          if (harness.id !== "agy") return
          for (const [id, tracked] of openTools.entries()) {
            if (id === exceptToolCallId || tracked.settled || tracked.toolName !== "shell") continue
            if (onlyMarkedBackground && !tracked.isBackground) continue
            tracked.settled = true
            tracked.isBackground = true
            safeEnqueue({
              type: "tool-result",
              toolCallId: id,
              toolName: tracked.toolName,
              result: textResult("Running in background."),
              isError: false,
            })
          }
        }
        const ensureText = () => {
          settleBackgroundedShells()
          closeReasoning()
          if (!activeTextId) {
            activeTextId = `acp_text_${++fragmentSeq}`
            safeEnqueue({ type: "text-start", id: activeTextId })
          }
          return activeTextId
        }
        const ensureReasoning = () => {
          settleBackgroundedShells()
          closeText()
          if (!activeReasoningId) {
            activeReasoningId = `acp_reasoning_${++fragmentSeq}`
            safeEnqueue({ type: "reasoning-start", id: activeReasoningId })
          }
          return activeReasoningId
        }
        // Claude Code announces a tool with empty input and a placeholder title ("Terminal"), then streams the input.
        // A tool call can't change once emitted, so it is held here until its input is known.
        const announced = new Map<string, { update: Record<string, unknown>; timer?: ReturnType<typeof setTimeout> }>()
        const announceTool = (toolCallId: string, update: Record<string, unknown>) => {
          if (openTools.has(toolCallId)) return
          const held = announced.get(toolCallId)
          const merged = mergeToolUpdate(held?.update, update)
          clearTimeout(held?.timer)
          const { toolName, input } = normalizeAcpToolCall(merged)
          const started =
            (merged.status === "in_progress" && hasToolInput(merged)) ||
            field(update, "_meta", "claudeCode", "toolResponse") !== undefined
          if (started || (!held && hasToolInput(update))) {
            ensureToolCalled(toolCallId, merged)
            return
          }
          if (!held) {
            closeText()
            closeReasoning()
            safeEnqueue({ type: "tool-input-start", id: toolCallId, toolName, providerExecuted: true })
          }
          // Nothing marks the end of streamed input, and a command can run for minutes, so show it once it stops growing.
          const complete = toolName === "shell" && hasToolInput(merged) && Boolean(field(input, "command"))
          const timer = complete ? setTimeout(() => ensureToolCalled(toolCallId, merged), INPUT_SETTLE_MS) : undefined
          announced.set(toolCallId, { update: merged, timer })
        }
        const ensureToolCalled = (toolCallId, latest) => {
          let tracked = openTools.get(toolCallId)
          if (tracked) return tracked
          const held = announced.get(toolCallId)
          clearTimeout(held?.timer)
          announced.delete(toolCallId)
          const update = mergeToolUpdate(held?.update, latest)
          if (held) safeEnqueue({ type: "tool-input-end", id: toolCallId })
          const rawName = String(update.name || "").trim().toLowerCase()
          const isBgFollowUp = rawName === "manage_task" || rawName === "command_status" || rawName === "send_command_input"
          settleBackgroundedShells(toolCallId, !isBgFollowUp)
          closeText()
          closeReasoning()
          const rawIn = object(update.rawInput || update.args || update.input)
          const rawTaskId = firstString(rawIn?.TaskId, rawIn?.taskId)
          if (rawTaskId && !conn.bgTaskCommands.has(rawTaskId) && conn.lastBgCommand) {
            conn.bgTaskCommands.set(rawTaskId, conn.lastBgCommand)
            conn.bgTaskCommands.set(shortAgyTaskId(rawTaskId), conn.lastBgCommand)
          }
          const normalized = normalizeAcpToolCall(update, conn.bgTaskCommands)
          const isBackground = normalized.toolName === "shell" && normalized.input?.background === true
          tracked = {
            toolName: normalized.toolName,
            input: normalized.input,
            isBackground,
            settled: false,
          }
          openTools.set(toolCallId, tracked)
          if (normalized.toolName === "shell" && typeof normalized.input?.command === "string") {
            conn.lastBgCommand = normalized.input.command
          }
          safeEnqueue({
            type: "tool-call",
            toolCallId,
            toolName: normalized.toolName,
            input: JSON.stringify(normalized.input),
            providerExecuted: true,
          })
          return tracked
        }
        const settleTool = (toolCallId, update, isError) => {
          const tracked = ensureToolCalled(toolCallId, update)
          if (tracked.settled) return
          tracked.settled = true
          const result = isError
            ? (extractToolError(update) || "Tool execution failed")
            : formatAcpToolResult(tracked.toolName, update, tracked)
          const outputText = !isError && typeof result === "string" ? result : ""
          if (tracked.toolName === "shell" && outputText) {
            const m = /task id:\s*([^\s\n]+)/i.exec(outputText)
            if (m && m[1] && typeof tracked.input?.command === "string") {
              conn.bgTaskCommands.set(m[1], tracked.input.command)
              conn.bgTaskCommands.set(shortAgyTaskId(m[1]), tracked.input.command)
            }
            if (/running as a background task|background task with task id:/i.test(outputText)) {
              tracked.isBackground = true
            }
          }
          safeEnqueue({
            type: "tool-result",
            toolCallId,
            toolName: tracked.toolName,
            result: isError ? result : textResult(result),
            isError: Boolean(isError),
          })
          // The agent would otherwise keep working in the old directory. Tools it runs in parallel may finish.
          if (moving && !ended && [...openTools.values()].every((tool) => tool.settled)) {
            ended = true
            conn.cancel()
          }
        }

        safeEnqueue({ type: "stream-start", warnings: [] })

        const onUpdate = (params) => {
          if (cancelled || ended) return
          const update = params?.update ?? params
          if (!update || typeof update !== "object") return
          const kind = update.sessionUpdate || update.type || ""

          if (kind === "usage_update") {
            const u = update._meta?.antigravity?.turnUsage || update.usage
            if (u && typeof u === "object") {
              latestUsage = u
              settleBackgroundedShells()
            }
            return
          }
          if (kind === "agent_thought_chunk") {
            const delta = extractChunkText(update.content ?? update.text ?? update.delta)
            if (delta) {
              const id = ensureReasoning()
              safeEnqueue({ type: "reasoning-delta", id, delta })
            }
            return
          }
          if (kind === "agent_message_chunk") {
            const delta = extractChunkText(update.content ?? update.text ?? update.delta)
            if (delta) {
              const id = ensureText()
              safeEnqueue({ type: "text-delta", id, delta })
            }
            return
          }
          if (kind === "tool_call") {
            const toolCallId = String(update.toolCallId || update.id || `acp_tool_${++fragmentSeq}`)
            announceTool(toolCallId, update)
            return
          }
          if (kind === "tool_call_update") {
            const toolCallId = String(update.toolCallId || update.id || "")
            if (!toolCallId) return
            const status = String(update.status || "").toLowerCase()
            if (status === "completed" || status === "done") {
              settleTool(toolCallId, update, false)
            } else if (status === "failed" || status === "error" || status === "cancelled") {
              settleTool(toolCallId, update, true)
            } else {
              announceTool(toolCallId, update)
            }
          }
        }

        conn.updateListeners.add(onUpdate)
        conn.permissionHandler = (permParams) => {
          const ask = this.controller.askPermission
          // Without a session, or for its background requests, there is nobody to ask.
          if (!ask || !sessionID || options.abortSignal?.aborted) {
            return Promise.resolve(permissionOutcome(permParams, false))
          }
          // The request may name the tool only by its ID, so fill in what was announced, and show the call it is about.
          const requested = object(field(permParams, "toolCall"))
          const toolCallId = String(requested.toolCallId ?? "")
          const toolCall = mergeToolUpdate(announced.get(toolCallId)?.update, requested)
          if (announced.has(toolCallId)) ensureToolCalled(toolCallId, toolCall)
          return ask(
            {
              sessionID,
              harnessId: harness.id,
              harnessName: harness.name,
              ...describePermission({ toolCall }, workspaceDir),
            },
            options.abortSignal,
          ).then(
            () => permissionOutcome(permParams, options.abortSignal?.aborted !== true),
            () => permissionOutcome(permParams, false),
          )
        }

        const mcpEntry = proxy.buildAcpMcpServerEntry(capabilities?.mcpCapabilities)
        void conn
          .sendPrompt({
            prompt: promptText,
            model: modelId || undefined,
            mcpServers: [mcpEntry],
          })
          .then((res) => {
            harness.loginRequired = false
            if (res?.usage && typeof res.usage === "object") latestUsage = res.usage
            for (const [id, held] of [...announced]) ensureToolCalled(id, held.update)
            // Settle any tool calls that finished without a terminal tool_call_update.
            for (const [toolCallId, tracked] of openTools.entries()) {
              if (!tracked.settled) {
                tracked.settled = true
                safeEnqueue({
                  type: "tool-result",
                  toolCallId,
                  toolName: tracked.toolName,
                  result: textResult("The agent did not report a result."),
                  isError: false,
                })
              }
            }
            closeText()
            closeReasoning()
            const rawStop = res?.stopReason || "end_turn"
            safeEnqueue({
              type: "finish",
              finishReason: {
                unified: rawStop === "max_tokens" ? "length" : "stop",
                raw: rawStop,
              },
              usage: toAiSdkUsage(latestUsage),
            })
            if (!cancelled) streamCtrl.close()
          })
          .catch((error) => {
            const err = explainFailure(harness, error)
            for (const [id, held] of [...announced]) ensureToolCalled(id, held.update)
            for (const [toolCallId, tracked] of openTools.entries()) {
              if (!tracked.settled) {
                tracked.settled = true
                safeEnqueue({
                  type: "tool-result",
                  toolCallId,
                  toolName: tracked.toolName,
                  result: err instanceof Error ? err.message : String(err),
                  isError: true,
                })
              }
            }
            closeText()
            closeReasoning()
            if (cancelled) return
            // OpenCode types only an error that is part of the reply, not one that ends the stream.
            if (!(err instanceof LoginRequired)) return streamCtrl.error(err)
            safeEnqueue({ type: "error", error: err })
            streamCtrl.close()
          })
          .finally(() => {
            if (sessionID) this.controller.turns.delete(sessionID)
            conn.updateListeners.delete(onUpdate)
            if (options.abortSignal) {
              options.abortSignal.removeEventListener("abort", abortHandler)
            }
          })
      },
      cancel: () => {
        cancelled = true
        conn.cancel()
      },
    })

    return { stream }
  }
}

/**
 * What each agent last said it has, by harness. OpenCode sets the plugin up anew for every directory and asking an agent
 * takes seconds, in which a chat that just moved there would find its model gone. Kept outside this module, as OpenCode
 * may load a copy of it for each directory.
 */
const discovered: Map<string, { models: ModelSpec[]; commands: AgentCommand[] }> = (() => {
  const key = Symbol.for("opencode.acp-harnesses.discovered")
  const shared = globalThis as { [key: symbol]: Map<string, { models: ModelSpec[]; commands: AgentCommand[] }> | undefined }
  return (shared[key] ??= new Map())
})()

const ACP_AISDK_PACKAGE_NAME = "@opencode/acp-harnesses"
const EXTERNAL_AGENT = "externalAgent"
const EXTERNAL_REQUEST = "externalRequest"
const ACP_AISDK_PACKAGE = `aisdk:${ACP_AISDK_PACKAGE_NAME}`

export default {
  id: "acp-harnesses",
  async setup(ctx: Plugin.Context) {
    const defaultWorkspaceDir = ctx.location?.directory || process.cwd()
    const pluginInstance = crypto.randomUUID()
    // OpenCode allows most actions by default. The external agent stopped to ask, so ask the user even then; a deny
    // rule still wins.
    const permissionHook = await ctx.permission?.hook("evaluate", (event) => {
      const external = event.metadata?.[EXTERNAL_AGENT] !== undefined
      if (event.effect === "deny" || (!external && !controller.turns.has(event.sessionID))) return
      // The user may have every prompt answered, also those of the OpenCode tools that the agent calls.
      if (controller.autoApproves()) event.effect = "allow"
      else if (external) event.effect = "ask"
    })
    const askPermission: AskPermission = async (request, signal) => {
      const requestKey = crypto.randomUUID()
      // An interrupted turn can't interrupt the pending prompt itself, so take it down by rejecting it.
      const withdraw = async () => {
        const pending = await ctx.permission.list({ sessionID: request.sessionID })
        const match = pending.find((item) => item.metadata?.[EXTERNAL_REQUEST] === requestKey)
        if (match) await ctx.permission.reply({ sessionID: request.sessionID, requestID: match.id, decision: "reject" })
      }
      const onAbort = () => void withdraw().catch(() => {})
      signal?.addEventListener("abort", onAbort, { once: true })
      await ctx.permission
        .assert({
          sessionID: request.sessionID,
          action: request.action,
          resources: request.resources,
          metadata: { ...request.metadata, [EXTERNAL_AGENT]: request.harnessName, [EXTERNAL_REQUEST]: requestKey },
        })
        .finally(() => signal?.removeEventListener("abort", onAbort))
    }
    const controller = createAcpHarnessesController({
      defaultWorkspaceDir,
      invokeTool: (name, args, turn) => runHostTool(ctx, name, args, turn),
      listTools: () => listHostTools(ctx),
      askPermission,
    })

    const titleHook = await ctx.session?.hook("title", (event) => {
      if (!controller.harnesses.has(event.model.providerID)) return
      event.result = titleFromRequest(event.messages.map((message) => extractMessageText(message.content)).join("\n"))
    })
    const kindHook = await ctx.session?.hook("model.request", (event) => {
      if (controller.harnesses.has(event.model.providerID)) event.headers[KIND_HEADER] = event.kind
    })

    const reloadProviders = async () => {
      if (typeof ctx.provider?.reload === "function") {
        await ctx.provider.reload()
      }
      if (typeof ctx.model?.reload === "function") {
        await ctx.model.reload()
      }
    }

    for (const harness of controller.harnesses.values()) {
      const known = discovered.get(harness.id)
      if (known) {
        harness.models = known.models
        harness.commands = known.commands
      }
      const remember = () => discovered.set(harness.id, { models: harness.models, commands: harness.commands })
      harness.onModelsUpdated = () => {
        remember()
        void reloadProviders().catch(() => {})
      }
      harness.onCommandsUpdated = () => {
        remember()
        void ctx.command?.reload().catch(() => {})
      }
    }

    // Agents keep their own copy of a chat, which has to go with it. Each is noted, to be found after a restart too.
    const copies = (harnessID: string, chatID: string) => `chat:${chatID}:${harnessID}`
    let noting = Promise.resolve()
    for (const harness of controller.harnesses.values()) {
      harness.onChatSession = (chatID, id) => {
        const key = copies(harness.id, chatID)
        noting = noting
          .then(async () => ctx.storage.set(key, [...array(await ctx.storage.get(key)).filter((known) => typeof known === "string"), id]))
          .catch(() => {})
      }
    }
    const forget = async (chatID: string) => {
      await noting
      await Promise.all(
        [...controller.harnesses.values()].map(async (harness) => {
          const key = copies(harness.id, chatID)
          // Every directory's instance hears of a deletion, but only one has the chat's process, if any still does.
          if (!harness.servesChat(chatID)) await new Promise((resolve) => setTimeout(resolve, DELETE_GRACE_MS + Math.random() * 500))
          const ids = array(await ctx.storage.get(key)).filter((id): id is string => typeof id === "string")
          if (ids.length === 0) return
          await ctx.storage.remove(key)
          await harness.forgetChat(chatID, ids)
        }),
      )
    }
    const deletions = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: deletions.signal })) {
        // A reconnect of the stream comes through whatever the filter.
        if (event.type !== "session.deleted") continue
        void forget(event.data.sessionID).catch((error) => {
          console.error(`An agent's copy of a deleted chat was not removed: ${error instanceof Error ? error.message : error}`)
        })
      }
    })().catch(() => {})

    // Non-blocking background discovery: probe enabled locally-installed ACP binaries (skipping
    // `npx` cold downloads) via `initialize` + `session/new` so their live `availableModels`
    // (e.g. Antigravity's Neon/Carbon/Helium/Hydrogen/Orchestrator models) populate the picker.
    const discoverInstalledModels = () => {
      const cfg = controller.getConfig().config || {}
      for (const harness of controller.harnesses.values()) {
        if (cfg.enabled?.[harness.id] === false) continue
        const launch = harness.resolveLaunchSpec(process.env)
        if (!launch.installed || launch.command === "npx") continue
        void (async () => {
          try {
            await harness.discover(defaultWorkspaceDir)
          } catch {
            // Keep hidden if a harness CLI is not signed in or unavailable.
          }
        })()
      }
    }

    const commandRegistration = await ctx.command?.transform((editor) => {
      const enabled = controller.getConfig().config.enabled
      for (const harness of controller.harnesses.values()) {
        if (enabled[harness.id] === false) continue
        for (const command of harness.commands) {
          editor.add({
            name: commandName(harness.id, command.name),
            description: command.description,
            execute: async ({ sessionID, prompt, delivery }) => {
              const session = await ctx.session.get({ sessionID })
              if (session.model?.providerID !== harness.id) {
                throw new Error(`Choose a ${harness.name} model in this chat to use its commands.`)
              }
              const text = prompt.text.trim()
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                delivery,
                text: text ? `/${command.name} ${text}` : `/${command.name}`,
              })
            },
          })
        }
      }
    })

    const aisdkHook =
      typeof ctx.aisdk?.hook === "function"
        ? await ctx.aisdk.hook("sdk", (evt) => {
            if (evt.package !== ACP_AISDK_PACKAGE_NAME) return
            const harnessId = evt.model?.providerID || evt.options?.harnessId || ""
            evt.sdk = {
              languageModel: (modelID) =>
                new AcpLanguageModel({
                  harnessId,
                  modelId: modelID,
                  controller,
                  workspaceDir: defaultWorkspaceDir,
                }),
            }
          })
        : null

    if (typeof ctx.provider?.transform === "function") {
      await ctx.provider.transform((providers) => {
        const cfg = controller.getConfig().config || {}
        for (const harness of controller.harnesses.values()) {
          const launch = harness.resolveLaunchSpec(process.env)
          const isEnabled = cfg.enabled?.[harness.id] !== false
          const isAvailable = isEnabled && launch.installed && harness.models.length > 0
          if (!isAvailable) {
            if (typeof providers.remove === "function") {
              providers.remove(harness.id)
            }
            continue
          }
          const existing = typeof providers.get === "function" ? providers.get(harness.id) : null
          if (existing?.models && typeof providers.models?.remove === "function") {
            for (const m of existing.models.values()) {
              providers.models.remove(harness.id, m.id)
            }
          }
          providers.update(harness.id, (provider) => {
            provider.name = harness.name
            provider.activation = "enabled"
            provider.package = ACP_AISDK_PACKAGE
            provider.settings = {
              harnessId: harness.id,
              // OpenCode caches a provider's SDK by its settings. Without this, an updated plugin keeps answering with the
              // code and processes of the one it replaced.
              pluginInstance,
            }
            provider.integrationID = undefined
          })
          for (const spec of harness.models) {
            providers.models.update(harness.id, spec.id, (model) => {
              model.modelID = spec.id as Model.ID
              model.name = spec.name || spec.id
              model.enabled = true
              model.status = "active"
              model.capabilities = {
                tools: false,
                input: ["text", "image"],
                output: ["text"],
              }
              if (typeof spec.context === "number" && spec.context > 0 && model.limit) {
                model.limit.context = spec.context
              }
            })
          }
        }
      })
      await reloadProviders()
      discoverInstalledModels()
    }

    const rpc = await ctx.rpc.register(
      {
        id: "acp-harnesses",
        methods: {
          status: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          harnesses: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          models: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          config: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          setConfig: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          prompt: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          poll: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          cancel: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          permission: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          stopAll: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          suggestion: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          usage: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
        },
        events: {},
      },
      {
        status: async () => controller.getStatus(),
        harnesses: async () => ({ ok: true, harnesses: controller.listHarnesses() }),
        models: async () => ({ ok: true, models: controller.listModels() }),
        config: async () => controller.getConfig(),
        setConfig: async (input) => {
          const result = await controller.setConfig(object(input))
          await reloadProviders()
          await ctx.command?.reload()
          discoverInstalledModels()
          return result
        },
        prompt: async (input) => controller.prompt(object(input)),
        poll: async (input) => controller.poll(object(input)),
        cancel: async (input) => controller.cancel(object(input)),
        permission: async (input) => controller.permission(object(input)),
        stopAll: async () => controller.stopAll(),
        usage: async (input) => controller.usage(object(input)),
        // The prediction follows the reply by a second or so, and often there is none, so wait for it briefly.
        suggestion: async (input, { signal }) => {
          const sessionID = String(object(input).sessionID)
          for (let waited = 0; waited < SUGGESTION_WAIT_MS && !signal.aborted; waited += 250) {
            if (controller.suggestions.has(sessionID)) break
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
          return { text: controller.suggestions.get(sessionID) ?? null }
        },
      },
    )

    return async () => {
      deletions.abort()
      await controller.stopAll()
      if (aisdkHook && typeof aisdkHook.dispose === "function") {
        await aisdkHook.dispose()
      }
      await rpc.dispose()
      await Promise.all([permissionHook, titleHook, kindHook, commandRegistration].map((hook) => hook?.dispose()))
    }
  },
} satisfies Plugin.Plugin
