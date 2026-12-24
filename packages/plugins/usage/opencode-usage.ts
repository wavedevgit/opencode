// OpenCode Usage & Token Analytics server plugin
// Zero external dependencies; read-only quota/balance & session token aggregation (zero user tokens spent).

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Connection, Plugin } from "@opencode/plugin"

type Fetch = (url: string, options?: RequestInit) => Promise<Pick<Response, "status" | "text">>
type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number }
type TokenCounts = Rates & { reasoning: number }
type UsageWindow = {
  label: string
  percent: number
  limited: boolean
  unlimited: boolean
  remaining: number | null
  limit: number | null
  resetsAtMs: number | null
}
type Credits = {
  remaining: number | null
  used: number | null
  limit: number | null
  currency: string
  unit: string | null
  unlimited: boolean
}
type AccountUsage = {
  provider: string
  providerName: string
  label: string
  active: boolean
  billing: string
  planType: string
  planPrice: string
  status: { kind: "ready" } | { kind: "unsupported"; reason: string } | { kind: "error"; message: string }
  windows: UsageWindow[]
  credits: Credits | null
  lifetimeUsd: number | null
  lifetimeLabel: string | null
}
type Credential = {
  id: string
  provider: string
  label: string
  active: boolean
  isOAuth: boolean
  token: string | null | undefined
  refresh: string | null
  expires: number
  clientId: string | null
  accountId: string | null
  metadata: Record<string, unknown>
}
type UsageOptions = {
  listIntegrations: () => Promise<unknown>
  getActiveConnection?: (id: string) => Promise<unknown>
  resolveConnection?: (connection: Connection.Info) => Promise<unknown>
  listModels?: () => Promise<unknown>
  listSessions?: () => Promise<unknown>
  /** Limits of the external coding agents, from the `acp-harnesses` plugin when it is installed. */
  listAgentUsage?: (refresh: boolean) => Promise<unknown>
  fetch?: Fetch
  now?: () => number
  homeDir?: string
}
type ModelRow = {
  provider: string
  modelId: string
  sessions: number
  tokens: TokenCounts
  estimatedApiUsd: number
  recordedCostUsd: number
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function field(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => object(current)[key], value)
}

const VERSION = "1.0.0"
const FETCH_TIMEOUT_MS = 6_000
const CONSOLE_TIMEOUT_MS = 15_000
const DEFAULT_CONSOLE_SERVER = "https://opencode.ai/console"
const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const
const MAX_SCAN_DEPTH = 6
const ACP_HARNESSES_RPC = {
  id: "acp-harnesses",
  methods: { usage: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA } },
  events: {},
} as const
const MAX_FILES_PER_HARNESS = 200
const MAX_SESSION_FILE_BYTES = 16 * 1024 * 1024

/** Deterministic 8-char short ID derived from a credential ID (FNV-1a 32-bit hex). */
export function shortId(raw: unknown) {
  const bytes = new TextEncoder().encode(String(raw ?? ""))
  let h = 0x811c9dc5
  for (const b of bytes) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

function asNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function formatUsd(val: number) {
  if (val > 0 && val < 0.01) return "<$0.01"
  return `$${val.toFixed(2)}`
}

function formatLifetimeLabel(lifetimeUsd: number | null, monthlyUsd: number | null = null) {
  if (lifetimeUsd === null || !Number.isFinite(lifetimeUsd) || lifetimeUsd < 0) return null
  if (monthlyUsd !== null && Number.isFinite(monthlyUsd) && monthlyUsd > 0) {
    return `${formatUsd(monthlyUsd)} this month · ${formatUsd(lifetimeUsd)} lifetime`
  }
  return `${formatUsd(lifetimeUsd)} lifetime`
}

export function parseTimestampMs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const n = Math.trunc(value)
    return n < 1_000_000_000_000 ? n * 1000 : n
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Math.trunc(Number(trimmed))
      if (!Number.isFinite(n)) return null
      return n < 1_000_000_000_000 ? n * 1000 : n
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function decodeJwtPayload(jwt: unknown) {
  if (typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
    const json = Buffer.from(padded, "base64").toString("utf8")
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === "object" ? object(parsed) : null
  } catch {
    return null
  }
}

export function providerDisplayName(id: string) {
  switch (id) {
    case "opencode":
      return "OpenCode"
    case "opencode-go":
      return "OpenCode Go"
    case "anthropic":
    case "claude":
    case "claude-agent":
      return "Anthropic (Claude)"
    case "openai":
      return "OpenAI"
    case "chatgpt":
    case "codex":
      return "ChatGPT / Codex"
    case "github-copilot":
    case "copilot":
      return "GitHub Copilot"
    case "google":
    case "google-ai-plan":
    case "gemini":
    case "google-gemini-cli":
      return "Google AI"
    case "openrouter":
      return "OpenRouter"
    case "deepseek":
      return "DeepSeek"
    case "moonshot":
    case "moonshotai":
    case "kimi":
    case "kimi-for-coding":
      return "Moonshot (Kimi)"
    case "siliconflow":
      return "SiliconFlow"
    case "together":
    case "togetherai":
      return "Together AI"
    case "fireworks":
    case "fireworks-ai":
      return "Fireworks AI"
    case "poe":
      return "Poe"
    case "chutes":
      return "Chutes"
    case "zai":
    case "z-ai":
    case "zai-coding-plan":
    case "zhipuai":
      return "Z.ai"
    case "minimax":
    case "minimax-coding-plan":
      return "MiniMax"
    case "nanogpt":
    case "nano-gpt":
      return "NanoGPT"
    case "synthetic":
      return "Synthetic"
    case "vercel":
    case "ai-gateway":
    case "gateway":
      return "Vercel AI Gateway"
    case "requesty":
      return "Requesty"
    case "novita":
    case "novita-ai":
      return "Novita AI"
    case "xai":
      return "xAI"
    default:
      return id
  }
}

export function defaultPlanAndPrice(provider: string, isOAuth: boolean) {
  switch (provider) {
    case "opencode":
      return { billing: "subscription", planType: "OpenCode", planPrice: "" }
    case "opencode-go":
      return { billing: "subscription", planType: "OpenCode Go", planPrice: "$10/mo" }
    case "anthropic":
    case "claude":
    case "claude-agent":
      return isOAuth
        ? { billing: "subscription", planType: "Claude Subscription", planPrice: "" }
        : { billing: "top_up", planType: "API Credits", planPrice: "Pay-as-you-go" }
    case "openai":
    case "chatgpt":
    case "codex":
      return isOAuth
        ? { billing: "subscription", planType: "ChatGPT Subscription", planPrice: "" }
        : { billing: "top_up", planType: "API Credits", planPrice: "Pay-as-you-go" }
    case "github-copilot":
    case "copilot":
      return { billing: "subscription", planType: "GitHub Copilot", planPrice: "" }
    case "google":
    case "google-ai-plan":
    case "gemini":
    case "google-gemini-cli":
      return isOAuth
        ? { billing: "subscription", planType: "Google AI Pro", planPrice: "$19.99/mo" }
        : { billing: "top_up", planType: "Gemini API", planPrice: "Pay-as-you-go" }
    case "poe":
      return { billing: "subscription", planType: "Poe", planPrice: "$19.99/mo" }
    case "zai":
    case "z-ai":
    case "zai-coding-plan":
    case "zhipuai":
      return { billing: "subscription", planType: "GLM Coding Plan", planPrice: "$3/mo" }
    case "minimax":
    case "minimax-coding-plan":
      return { billing: "subscription", planType: "MiniMax Coding", planPrice: "$10/mo" }
    case "chutes":
      return { billing: "subscription", planType: "Chutes", planPrice: "$3/mo" }
    case "synthetic":
      return { billing: "subscription", planType: "Synthetic", planPrice: "$20/mo" }
    case "openrouter":
    case "deepseek":
    case "moonshot":
    case "moonshotai":
    case "kimi":
    case "kimi-for-coding":
    case "siliconflow":
    case "nanogpt":
    case "nano-gpt":
    case "vercel":
    case "ai-gateway":
    case "gateway":
    case "requesty":
    case "novita":
    case "novita-ai":
    case "together":
    case "togetherai":
    case "fireworks":
    case "fireworks-ai":
    case "xai":
      return { billing: "top_up", planType: "Top-up", planPrice: "Pay-as-you-go" }
    default:
      return { billing: "connected", planType: "Connected", planPrice: "" }
  }
}

export function refinePlanPrice(provider: string, rawPlan: unknown) {
  const lower = String(rawPlan ?? "").toLowerCase()
  switch (provider) {
    case "openai":
    case "chatgpt":
    case "codex":
      if (lower.includes("pro")) return { planType: "ChatGPT Pro", planPrice: "$200/mo" }
      if (lower.includes("plus")) return { planType: "ChatGPT Plus", planPrice: "$20/mo" }
      if (lower.includes("go")) return { planType: "ChatGPT Go", planPrice: "$8/mo" }
      if (lower.includes("team") || lower.includes("business")) {
        return { planType: "ChatGPT Team", planPrice: "$25/mo" }
      }
      if (lower.includes("enterprise")) return { planType: "ChatGPT Enterprise", planPrice: "Custom" }
      if (lower.includes("free")) return { planType: "ChatGPT Free", planPrice: "$0/mo" }
      return { planType: String(rawPlan ?? ""), planPrice: "" }
    case "anthropic":
    case "claude":
    case "claude-agent":
      if (lower.includes("20x")) return { planType: "Claude Max 20x", planPrice: "$200/mo" }
      if (lower.includes("5x") || lower.includes("max")) return { planType: "Claude Max 5x", planPrice: "$100/mo" }
      if (lower.includes("team")) return { planType: "Claude Team", planPrice: "$25/mo" }
      if (lower.includes("pro")) return { planType: "Claude Pro", planPrice: "$20/mo" }
      if (lower.includes("free")) return { planType: "Claude Free", planPrice: "$0/mo" }
      return { planType: String(rawPlan ?? ""), planPrice: "" }
    case "github-copilot":
    case "copilot":
      if (lower.includes("pro_plus") || lower.includes("pro+")) {
        return { planType: "Copilot Pro+", planPrice: "$39/mo" }
      }
      if (lower.includes("enterprise")) return { planType: "Copilot Enterprise", planPrice: "$39/mo" }
      if (lower.includes("business")) return { planType: "Copilot Business", planPrice: "$19/mo" }
      if (lower.includes("free")) return { planType: "Copilot Free", planPrice: "$0/mo" }
      if (lower.includes("pro") || lower.includes("individual")) {
        return { planType: "Copilot Pro", planPrice: "$10/mo" }
      }
      return { planType: String(rawPlan ?? ""), planPrice: "" }
    default:
      return { planType: String(rawPlan ?? ""), planPrice: "" }
  }
}

async function fetchJson(fetchImpl: Fetch, url: string, options: { timeoutMs?: number; method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<
  { ok: true; status: number; data: unknown } | { ok: false; status: number; error: string }
> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetchImpl(url, {
      method: options.method ?? "GET",
      headers: {
        Accept: "application/json",
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
    })
    const status = resp.status
    const text = await resp.text()
    if (status < 200 || status >= 300) {
      return { ok: false, status, error: `HTTP ${status}` }
    }
    try {
      return { ok: true, status, data: JSON.parse(text) }
    } catch (err) {
      return { ok: false, status, error: err instanceof Error ? err.message : "Invalid JSON" }
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function refreshChatgptToken(fetchImpl: Fetch, refreshToken: string, clientId: string) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    resource: "https://api.openai.com/v1",
  }).toString()
  const res = await fetchJson(fetchImpl, "https://auth.openai.com/api/accounts/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  })
  if (!res.ok) return null
  const token = field(res.data, "access_token")
  return typeof token === "string" ? token : null
}

function consoleServerUrl(metadata: Record<string, unknown>) {
  const raw = typeof metadata?.server === "string" && metadata.server.trim() ? metadata.server.trim() : DEFAULT_CONSOLE_SERVER
  return raw.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, DEFAULT_CONSOLE_SERVER)
}

async function probeOpenCode(fetchImpl: Fetch, cred: Credential, usage: AccountUsage) {
  if (!cred.token) {
    usage.status = { kind: "unsupported", reason: "Unavailable — managed externally." }
    return
  }
  const workspaceID = typeof cred.metadata?.orgID === "string" ? cred.metadata.orgID : null
  if (!workspaceID) {
    usage.status = {
      kind: "unsupported",
      reason: "Unavailable — no active OpenCode Go plan or workspace budget on this account.",
    }
    return
  }
  const server = consoleServerUrl(cred.metadata)
  const origin = new URL(server).origin
  const [budgetsRes, goRes] = await Promise.all([
    fetchJson(fetchImpl, `${server}/api/policies/current-budgets`, {
      timeoutMs: CONSOLE_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${cred.token}`,
        "x-org-id": workspaceID,
      },
    }),
    fetchJson(fetchImpl, `${origin}/zen/go/v1/usage`, {
      timeoutMs: CONSOLE_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${cred.token}`,
        "x-opencode-org-id": workspaceID,
      },
    }),
  ])

  const budgetsOk = budgetsRes.ok || budgetsRes.status === 403
  const goOk = goRes.ok || goRes.status === 403
  if (!budgetsOk && !goOk) {
    usage.status = {
      kind: "unsupported",
      reason: "Unavailable — couldn't reach OpenCode Console right now.",
    }
    return
  }

  const goUsage = goRes.ok ? field(goRes.data, "usage") : null
  if (goUsage && typeof goUsage === "object") {
    usage.planType = "OpenCode Go"
    usage.planPrice = "$10/mo"
    for (const [field, label] of [
      ["rolling", "5-hour rolling"],
      ["weekly", "Weekly"],
      ["monthly", "Monthly"],
    ]) {
      const m = object(object(goUsage)[field])
      const pct = asNumber(m?.percent)
      if (m && pct !== null) {
        usage.windows.push({
          label,
          percent: clamp(pct, 0, 100),
          limited: m.status === "rate-limited" || m.limited === true,
          unlimited: false,
          remaining: null,
          limit: null,
          resetsAtMs: parseTimestampMs(m.resetsAt),
        })
      }
    }
  } else if (typeof cred.metadata?.orgName === "string" && cred.metadata.orgName.trim()) {
    usage.planType = `Console (${cred.metadata.orgName.trim()})`
    usage.planPrice = "Pay-as-you-go"
  }

  if (budgetsRes.ok && Array.isArray(budgetsRes.data)) {
    let totalLimit = 0
    let totalSpent = 0
    for (const value of array(budgetsRes.data)) {
      const b = object(value)
      const lim = asNumber(b?.limitDollars ?? b?.limit)
      const sp = asNumber(b?.spentDollars ?? b?.spent)
      if (lim !== null && sp !== null) {
        totalLimit += lim
        totalSpent += sp
      }
    }
    if (totalLimit > 0) {
      usage.credits = {
        remaining: Math.max(0, totalLimit - totalSpent),
        used: totalSpent,
        limit: totalLimit,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
    }
    if (totalSpent > 0) {
      usage.lifetimeUsd = totalSpent
      usage.lifetimeLabel = `${formatUsd(totalSpent)} spent`
    }
  }

  usage.status = { kind: "ready" }
}

async function probeOpenAIOAuth(fetchImpl: Fetch, now: () => number, cred: Credential, usage: AccountUsage) {
  let token = cred.token
  if (cred.expires > 0 && cred.expires <= now() + 30_000 && cred.refresh && cred.clientId) {
    const fresh = await refreshChatgptToken(fetchImpl, cred.refresh, cred.clientId)
    if (fresh) token = fresh
  }

  let accountId = cred.accountId
  const claims = decodeJwtPayload(token)
  const authClaims = object(claims?.["https://api.openai.com/auth"])
  if (authClaims && typeof authClaims === "object") {
    if (typeof authClaims.chatgpt_plan_type === "string") {
      const refined = refinePlanPrice(cred.provider, authClaims.chatgpt_plan_type)
      usage.planType = refined.planType
      usage.planPrice = refined.planPrice
    }
    if (!accountId && typeof authClaims.chatgpt_account_id === "string") {
      accountId = authClaims.chatgpt_account_id
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "OpenCode",
    ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
  }

  const res = await fetchJson(fetchImpl, "https://chatgpt.com/backend-api/wham/usage", { headers })
  if (!res.ok) {
    const reason =
      res.status === 401 || res.status === 403
        ? "Unavailable — this ChatGPT sign-in doesn't allow viewing usage limits."
        : "Unavailable — couldn't reach ChatGPT right now."
    usage.status = { kind: "unsupported", reason }
    return
  }

  const d = object(res.data)
  if (typeof d?.plan_type === "string") {
    const refined = refinePlanPrice(cred.provider, d.plan_type)
    usage.planType = refined.planType
    usage.planPrice = refined.planPrice
  }
  const rl = d?.rate_limit
  if (rl && typeof rl === "object") {
    for (const [key, defaultLbl] of [
      ["primary_window", "5-hour window"],
      ["secondary_window", "Weekly window"],
    ]) {
      const w = object(object(rl)[key])
      const pct = asNumber(w?.used_percent)
      if (w && pct !== null) {
        const secs = asNumber(w.limit_window_seconds)
        const label = secs === 18_000 ? "5-hour window" : secs === 604_800 ? "Weekly window" : defaultLbl
        const clamped = clamp(pct, 0, 100)
        usage.windows.push({
          label,
          percent: clamped,
          limited: clamped >= 100,
          unlimited: false,
          remaining: null,
          limit: null,
          resetsAtMs: parseTimestampMs(w.reset_at),
        })
      }
    }
  }
  const credits = object(d.credits)
  if (credits.has_credits === true) {
    usage.credits = {
      remaining: asNumber(credits.balance),
      used: null,
      limit: null,
      currency: "USD",
      unit: null,
      unlimited: credits.unlimited === true,
    }
  }
  usage.status = { kind: "ready" }
}

async function probeProvider(fetchImpl: Fetch, now: () => number, cred: Credential, usage: AccountUsage) {
  if (cred.provider === "opencode" || cred.provider === "opencode-go") {
    await probeOpenCode(fetchImpl, cred, usage)
    return
  }
  if (!cred.token) {
    usage.status = { kind: "unsupported", reason: "Unavailable — managed externally." }
    return
  }

  const bearer = `Bearer ${cred.token}`

  switch (cred.provider) {
    case "anthropic":
    case "claude":
    case "claude-agent": {
      if (!cred.isOAuth) {
        usage.status = {
          kind: "unsupported",
          reason: "Unavailable — API keys don't include subscription usage limits.",
        }
        return
      }
      const headers = { Authorization: bearer, "anthropic-beta": "oauth-2025-04-20" }
      const [profRes, usageRes] = await Promise.all([
        fetchJson(fetchImpl, "https://api.anthropic.com/api/oauth/profile", { headers }),
        fetchJson(fetchImpl, "https://api.anthropic.com/api/oauth/usage", { headers }),
      ])
      if (profRes.ok) {
        const tier = field(profRes.data, "organization", "rate_limit_tier") ?? field(profRes.data, "organization", "organization_type")
        if (typeof tier === "string") {
          const refined = refinePlanPrice(cred.provider, tier)
          usage.planType = refined.planType
          usage.planPrice = refined.planPrice
        }
      }
      if (!usageRes.ok) {
        usage.status = { kind: "error", message: `Claude usage check failed (${usageRes.error})` }
        return
      }
      const d = object(usageRes.data)
      for (const [key, label] of [
        ["five_hour", "5-hour window"],
        ["seven_day", "7-day window"],
        ["seven_day_opus", "7-day Opus"],
        ["seven_day_sonnet", "7-day Sonnet"],
      ]) {
        const w = object(d[key])
        const pct = asNumber(w?.utilization)
        if (w && pct !== null) {
          const clamped = clamp(pct, 0, 100)
          usage.windows.push({
            label,
            percent: clamped,
            limited: clamped >= 100,
            unlimited: false,
            remaining: null,
            limit: null,
            resetsAtMs: parseTimestampMs(w.resets_at),
          })
        }
      }
      const extraUsage = object(d.extra_usage)
      if (extraUsage.is_enabled === true) {
        const usedExtra = asNumber(extraUsage.used_credits)
        usage.credits = {
          remaining: null,
          used: usedExtra,
          limit: asNumber(extraUsage.monthly_limit),
          currency: "USD",
          unit: null,
          unlimited: false,
        }
        if (usedExtra !== null && usedExtra > 0) {
          usage.lifetimeUsd = usedExtra
          usage.lifetimeLabel = `${formatUsd(usedExtra)} extra usage this month`
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "openai":
    case "chatgpt":
    case "codex": {
      if (!cred.isOAuth) {
        usage.status = {
          kind: "unsupported",
          reason: "Unavailable — API keys don't include subscription usage limits.",
        }
        return
      }
      await probeOpenAIOAuth(fetchImpl, now, cred, usage)
      return
    }

    case "github-copilot":
    case "copilot": {
      const res = await fetchJson(fetchImpl, "https://api.github.com/copilot_internal/user", {
        headers: {
          Authorization: `token ${cred.token}`,
          "Editor-Version": "vscode/1.99.0",
        },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Copilot quota check failed (${res.error})` }
        return
      }
      const d = object(res.data)
      if (typeof d?.copilot_plan === "string") {
        const refined = refinePlanPrice(cred.provider, d.copilot_plan)
        usage.planType = refined.planType
        usage.planPrice = refined.planPrice
      }
      const resetMs = parseTimestampMs(d?.quota_reset_date)
      const snaps = d?.quota_snapshots
      if (snaps && typeof snaps === "object") {
        for (const [key, label] of [
          ["premium_interactions", "Premium requests"],
          ["chat", "Chat"],
          ["completions", "Completions"],
        ]) {
          const s = object(object(snaps)[key])
          if (!s || typeof s !== "object") continue
          if (s.unlimited === true) {
            usage.windows.push({
              label,
              percent: 0,
              limited: false,
              unlimited: true,
              remaining: null,
              limit: null,
              resetsAtMs: resetMs,
            })
          } else {
            const remPct = asNumber(s.percent_remaining)
            if (remPct !== null) {
              const clamped = clamp(100 - remPct, 0, 100)
              usage.windows.push({
                label,
                percent: clamped,
                limited: clamped >= 100,
                unlimited: false,
                remaining: asNumber(s.remaining),
                limit: asNumber(s.entitlement),
                resetsAtMs: resetMs,
              })
            }
          }
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "google":
    case "google-ai-plan":
    case "gemini":
    case "google-gemini-cli": {
      if (!cred.isOAuth) {
        usage.status = {
          kind: "unsupported",
          reason: "Unavailable — API keys don't include subscription usage limits.",
        }
        return
      }
      const res = await fetchJson(
        fetchImpl,
        "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
        {
          method: "POST",
          headers: { Authorization: bearer, "Content-Type": "application/json" },
          body: "{}",
        },
      )
      if (!res.ok) {
        usage.status = { kind: "error", message: `Google AI quota check failed (${res.error})` }
        return
      }
      if (Array.isArray(field(res.data, "buckets"))) {
        for (const value of array(field(res.data, "buckets"))) {
          const b = object(value)
          const rem = asNumber(b?.remainingFraction)
          if (rem !== null) {
            const clamped = clamp((1 - rem) * 100, 0, 100)
            const label = typeof b?.modelId === "string" && b.modelId ? b.modelId : "Quota"
            usage.windows.push({
              label,
              percent: clamped,
              limited: clamped >= 100,
              unlimited: false,
              remaining: null,
              limit: null,
              resetsAtMs: parseTimestampMs(b?.resetTime),
            })
          }
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "openrouter": {
      const creditsRes = await fetchJson(fetchImpl, "https://openrouter.ai/api/v1/credits", {
        headers: { Authorization: bearer },
      })
      if (creditsRes.ok) {
        const total = asNumber(field(creditsRes.data, "data", "total_credits"))
        const used = asNumber(field(creditsRes.data, "data", "total_usage"))
        if (total !== null && used !== null) {
          usage.credits = {
            remaining: Math.max(0, total - used),
            used,
            limit: total,
            currency: "USD",
            unit: null,
            unlimited: false,
          }
          usage.lifetimeUsd = used
          usage.lifetimeLabel = formatLifetimeLabel(used)
          usage.status = { kind: "ready" }
          return
        }
      }
      const keyRes = await fetchJson(fetchImpl, "https://openrouter.ai/api/v1/auth/key", {
        headers: { Authorization: bearer },
      })
      if (!keyRes.ok) {
        usage.status = { kind: "error", message: `OpenRouter check failed (${keyRes.error})` }
        return
      }
      const rawKey = field(keyRes.data, "data")
      const k = rawKey && typeof rawKey === "object" ? object(rawKey) : null
      if (k && typeof k === "object") {
        const used = asNumber(k.usage)
        const monthly = asNumber(k.usage_monthly)
        usage.credits = {
          remaining: asNumber(k.limit_remaining),
          used,
          limit: asNumber(k.limit),
          currency: "USD",
          unit: null,
          unlimited: false,
        }
        if (used !== null && used >= 0) {
          usage.lifetimeUsd = used
          usage.lifetimeLabel = formatLifetimeLabel(used, monthly)
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "deepseek": {
      const res = await fetchJson(fetchImpl, "https://api.deepseek.com/user/balance", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `DeepSeek check failed (${res.error})` }
        return
      }
      const firstValue = array(field(res.data, "balance_infos"))[0]
      const first = firstValue ? object(firstValue) : null
      if (first) {
        const currency = typeof first.currency === "string" ? first.currency : "USD"
        const used = asNumber(first.total_usage ?? first.used_balance)
        usage.credits = {
          remaining: asNumber(first.total_balance),
          used,
          limit: null,
          currency,
          unit: null,
          unlimited: false,
        }
        if (used !== null && used >= 0 && currency.toUpperCase() === "USD") {
          usage.lifetimeUsd = used
          usage.lifetimeLabel = formatLifetimeLabel(used)
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "moonshot":
    case "moonshotai":
    case "kimi":
    case "kimi-for-coding": {
      let res = await fetchJson(fetchImpl, "https://api.moonshot.ai/v1/users/me/balance", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        res = await fetchJson(fetchImpl, "https://api.moonshot.cn/v1/users/me/balance", {
          headers: { Authorization: bearer },
        })
      }
      if (!res.ok) {
        usage.status = { kind: "error", message: `Moonshot check failed (${res.error})` }
        return
      }
      usage.credits = {
        remaining: asNumber(field(res.data, "data", "available_balance")),
        used: null,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
      usage.status = { kind: "ready" }
      return
    }

    case "siliconflow": {
      const res = await fetchJson(fetchImpl, "https://api.siliconflow.cn/v1/user/info", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `SiliconFlow check failed (${res.error})` }
        return
      }
      const inner = object(field(res.data, "data"))
      usage.credits = {
        remaining: asNumber(inner?.totalBalance ?? inner?.balance),
        used: null,
        limit: null,
        currency: "CNY",
        unit: null,
        unlimited: false,
      }
      usage.status = { kind: "ready" }
      return
    }

    case "poe": {
      const res = await fetchJson(fetchImpl, "https://api.poe.com/usage/current_balance", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Poe check failed (${res.error})` }
        return
      }
      usage.credits = {
        remaining: asNumber(field(res.data, "current_point_balance")),
        used: null,
        limit: null,
        currency: "USD",
        unit: "pts",
        unlimited: false,
      }
      usage.status = { kind: "ready" }
      return
    }

    case "chutes": {
      const res = await fetchJson(fetchImpl, "https://api.chutes.ai/users/me/quota_usage/me", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Chutes check failed (${res.error})` }
        return
      }
      const lim = asNumber(field(res.data, "quota"))
      const used = asNumber(field(res.data, "used")) ?? 0
      const pct = lim && lim > 0 ? clamp((used / lim) * 100, 0, 100) : 0
      usage.windows.push({
        label: "Daily quota",
        percent: pct,
        limited: pct >= 100,
        unlimited: false,
        remaining: lim !== null ? Math.max(0, lim - used) : null,
        limit: lim,
        resetsAtMs: null,
      })
      usage.status = { kind: "ready" }
      return
    }

    case "zai":
    case "z-ai":
    case "zai-coding-plan":
    case "zhipuai": {
      const res = await fetchJson(fetchImpl, "https://api.z.ai/api/monitor/usage/quota/limit", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Z.ai check failed (${res.error})` }
        return
      }
      if (Array.isArray(field(res.data, "data", "limits"))) {
        for (const value of array(field(res.data, "data", "limits"))) {
          const item = object(value)
          const pct = clamp(asNumber(item?.percentage) ?? 0, 0, 100)
          const label =
            item?.type === "TOKENS_LIMIT"
              ? "5-hour token quota"
              : item?.type === "TIME_LIMIT"
                ? "MCP quota"
                : typeof item?.type === "string" && item.type
                  ? item.type
                  : "Quota"
          usage.windows.push({
            label,
            percent: pct,
            limited: pct >= 100,
            unlimited: false,
            remaining: null,
            limit: null,
            resetsAtMs: parseTimestampMs(item?.nextResetTime),
          })
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "minimax":
    case "minimax-coding-plan": {
      const res = await fetchJson(
        fetchImpl,
        "https://www.minimax.io/v1/api/openplatform/coding_plan/remains",
        { headers: { Authorization: bearer } },
      )
      if (!res.ok) {
        usage.status = { kind: "error", message: `MiniMax check failed (${res.error})` }
        return
      }
      if (Array.isArray(field(res.data, "model_remains"))) {
        for (const value of array(field(res.data, "model_remains"))) {
          const m = object(value)
          const total = asNumber(m?.current_interval_total_count)
          const used = asNumber(m?.current_interval_usage_count)
          if (total !== null && used !== null && total > 0) {
            const pct = clamp((used / total) * 100, 0, 100)
            const label = typeof m?.model_name === "string" && m.model_name ? m.model_name : "5-hour coding plan"
            usage.windows.push({
              label,
              percent: pct,
              limited: pct >= 100,
              unlimited: false,
              remaining: Math.max(0, total - used),
              limit: total,
              resetsAtMs: null,
            })
          }
        }
      }
      usage.status = { kind: "ready" }
      return
    }

    case "nanogpt":
    case "nano-gpt": {
      const res = await fetchJson(fetchImpl, "https://nano-gpt.com/api/check-balance", {
        method: "POST",
        headers: { "x-api-key": cred.token, "Content-Type": "application/json" },
        body: "{}",
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `NanoGPT check failed (${res.error})` }
        return
      }
      usage.credits = {
        remaining: asNumber(field(res.data, "usd_balance") ?? field(res.data, "balance")),
        used: null,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
      usage.status = { kind: "ready" }
      return
    }

    case "synthetic": {
      const res = await fetchJson(fetchImpl, "https://api.synthetic.new/v2/quotas", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Synthetic check failed (${res.error})` }
        return
      }
      const rawSubscription = field(res.data, "subscription")
      const sub = rawSubscription && typeof rawSubscription === "object" ? object(rawSubscription) : null
      if (sub && typeof sub === "object") {
        const lim = asNumber(sub.limit)
        const used = asNumber(sub.requests) ?? 0
        const pct = lim && lim > 0 ? clamp((used / lim) * 100, 0, 100) : 0
        usage.windows.push({
          label: "5-hour window",
          percent: pct,
          limited: pct >= 100,
          unlimited: false,
          remaining: lim !== null ? Math.max(0, lim - used) : null,
          limit: lim,
          resetsAtMs: parseTimestampMs(sub.renewsAt),
        })
      }
      usage.status = { kind: "ready" }
      return
    }

    case "vercel":
    case "ai-gateway":
    case "gateway": {
      const res = await fetchJson(fetchImpl, "https://ai-gateway.vercel.sh/v1/credits", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Vercel check failed (${res.error})` }
        return
      }
      const totalUsed = asNumber(field(res.data, "total_used"))
      usage.credits = {
        remaining: asNumber(field(res.data, "balance")),
        used: totalUsed,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
      if (totalUsed !== null && totalUsed >= 0) {
        usage.lifetimeUsd = totalUsed
        usage.lifetimeLabel = formatLifetimeLabel(totalUsed)
      }
      usage.status = { kind: "ready" }
      return
    }

    case "requesty": {
      const res = await fetchJson(fetchImpl, "https://router.requesty.ai/v1/organization/balance", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Requesty check failed (${res.error})` }
        return
      }
      const totalUsed = asNumber(field(res.data, "total_used") ?? field(res.data, "spent"))
      usage.credits = {
        remaining: asNumber(field(res.data, "balance") ?? field(res.data, "credits")),
        used: totalUsed,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
      if (totalUsed !== null && totalUsed >= 0) {
        usage.lifetimeUsd = totalUsed
        usage.lifetimeLabel = formatLifetimeLabel(totalUsed)
      }
      usage.status = { kind: "ready" }
      return
    }

    case "novita":
    case "novita-ai": {
      const res = await fetchJson(fetchImpl, "https://api.novita.ai/v3/user", {
        headers: { Authorization: bearer },
      })
      if (!res.ok) {
        usage.status = { kind: "error", message: `Novita check failed (${res.error})` }
        return
      }
      const raw = asNumber(field(res.data, "credit_balance"))
      const rawUsed = asNumber(field(res.data, "credit_used") ?? field(res.data, "total_spent"))
      const usedUsd =
        field(res.data, "credit_used") !== undefined && rawUsed !== null
          ? rawUsed / 10_000
          : rawUsed
      usage.credits = {
        remaining: raw !== null ? raw / 10_000 : null,
        used: usedUsd,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
      }
      if (usedUsd !== null && usedUsd >= 0) {
        usage.lifetimeUsd = usedUsd
        usage.lifetimeLabel = formatLifetimeLabel(usedUsd)
      }
      usage.status = { kind: "ready" }
      return
    }

    default: {
      usage.status = {
        kind: "unsupported",
        reason: "Unavailable — this provider doesn't report usage limits.",
      }
    }
  }
}

function fallbackRates(modelId: unknown) {
  const m = String(modelId ?? "").toLowerCase()
  if (m.includes("opus-4-5") || m.includes("opus-4.5") || m.includes("opus-4-6") || m.includes("opus-4.6")) {
    return { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }
  }
  if (m.includes("opus")) return { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 }
  if (m.includes("sonnet")) return { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }
  if (m.includes("haiku")) return { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 }
  if (m.includes("gpt-5") && m.includes("mini")) {
    return { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 }
  }
  if (m.includes("gpt-5") && m.includes("nano")) {
    return { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 }
  }
  if (m.includes("gpt-5") || m.includes("gpt-6") || m.includes("codex")) {
    return { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 }
  }
  if (m.includes("gpt-4o-mini")) return { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 }
  if (m.includes("gpt-4o") || m.includes("gpt-4.1")) {
    return { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 }
  }
  if (m.includes("o4-mini") || m.includes("o3-mini")) {
    return { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 }
  }
  if (m.includes("o3")) return { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 }
  if (m.includes("gemini") && m.includes("flash")) {
    return { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 }
  }
  if (m.includes("gemini")) return { input: 1.25, output: 10.0, cacheRead: 0.31, cacheWrite: 1.25 }
  if (m.includes("deepseek-r1") || m.includes("reasoner")) {
    return { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 }
  }
  if (m.includes("deepseek")) return { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 }
  if (m.includes("kimi") || m.includes("moonshot")) {
    return { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 }
  }
  if (m.includes("glm") || m.includes("minimax") || m.includes("qwen")) {
    return { input: 0.5, output: 2.0, cacheRead: 0.1, cacheWrite: 0.5 }
  }
  if (m.includes("grok")) return { input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 3.0 }
  return { input: 1.5, output: 6.0, cacheRead: 0.15, cacheWrite: 1.5 }
}

function buildModelCatalog(models: unknown) {
  const map = new Map<string, Rates>()
  if (!Array.isArray(models)) return map
  for (const value of array(models)) {
    const m = object(value)
    if (!m || typeof m.id !== "string") continue
    const provider = typeof m.providerID === "string" ? m.providerID : ""
    const costValue = Array.isArray(m.cost) ? array(m.cost)[0] : m.cost
    const cost = costValue && typeof costValue === "object" ? object(costValue) : null
    if (!cost || typeof cost !== "object") continue
    const input = asNumber(cost.input) ?? 0
    const output = asNumber(cost.output) ?? 0
    if (input <= 0 && output <= 0) continue
    const rates = {
      input,
      output,
      cacheRead: asNumber(field(cost.cache, "read")) ?? input * 0.1,
      cacheWrite: asNumber(field(cost.cache, "write")) ?? input * 1.25,
    }
    if (provider) {
      map.set(`${provider.toLowerCase()}:${m.id}`, rates)
    }
    const lowerId = m.id.toLowerCase()
    if (!map.has(lowerId)) map.set(lowerId, rates)
  }
  return map
}

function estimateCostUsd(rates: Rates, tokens: TokenCounts) {
  return (
    (tokens.input * rates.input +
      (tokens.output + tokens.reasoning) * rates.output +
      tokens.cacheRead * rates.cacheRead +
      tokens.cacheWrite * rates.cacheWrite) /
    1_000_000
  )
}

function emptyTokenCounts() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

function tokenTotal(t: TokenCounts) {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
}

function addTokens(dst: TokenCounts, src: TokenCounts) {
  dst.input += src.input
  dst.output += src.output
  dst.reasoning += src.reasoning
  dst.cacheRead += src.cacheRead
  dst.cacheWrite += src.cacheWrite
}

function inferProviderFromModel(modelId: unknown, fallbackProvider: string) {
  const m = String(modelId ?? "").toLowerCase()
  if (m.includes("claude")) return "anthropic"
  if (m.includes("gpt") || m.includes("codex") || /^o[134](-|$)/.test(m)) return "openai"
  if (m.includes("gemini")) return "google"
  if (m.includes("deepseek")) return "deepseek"
  if (m.includes("kimi") || m.includes("moonshot")) return "moonshot"
  return fallbackProvider
}

function truncateTitle(raw: unknown) {
  const clean = String(raw ?? "").replace(/\s+/g, " ").trim()
  if (!clean) return ""
  return clean.length > 80 ? `${clean.slice(0, 77)}…` : clean
}

function extractTextContent(content: unknown) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    for (const part of array(content)) {
      if (typeof part === "string" && part.trim()) return part
      const text = field(part, "text")
      if (part && typeof part === "object" && typeof text === "string" && text.trim()) {
        return text
      }
    }
  }
  return ""
}

function walkBoundedFiles(rootDir: string, matchFile: (fullPath: string, name: string) => boolean, maxDepth = MAX_SCAN_DEPTH, maxFiles = MAX_FILES_PER_HARNESS) {
  const found: { filePath: string; mtimeMs: number }[] = []
  function visit(dir: string, depth: number) {
    if (depth > maxDepth || found.length >= maxFiles) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) return
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
      } else if (entry.isFile() && matchFile(full, entry.name)) {
        try {
          const st = fs.statSync(full)
          if (st.size > 0 && st.size <= MAX_SESSION_FILE_BYTES) {
            found.push({ filePath: full, mtimeMs: Math.trunc(st.mtimeMs) })
          }
        } catch {}
      }
    }
  }
  visit(rootDir, 0)
  return found
}

function parseClaudeCodeFile(filePath: string, mtimeMs: number) {
  let raw
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  const byMessageId = new Map<string, { model: string; counts: TokenCounts }>()
  const anonymous: { model: string; counts: TokenCounts }[] = []
  const modelTotals = new Map<string, number>()
  let title = ""
  let updated = mtimeMs
  let sessionId = path.basename(filePath, ".jsonl")

  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = object(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object") continue
    if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId
    const ts = parseTimestampMs(obj.timestamp)
    if (ts !== null && ts > updated) updated = ts

    if (!title && typeof obj.summary === "string" && obj.summary.trim()) {
      title = truncateTitle(obj.summary)
    }
    if (!title && (obj.type === "user" || field(obj.message, "role") === "user")) {
      const text = extractTextContent(field(obj.message, "content") ?? obj.content)
      if (text) title = truncateTitle(text)
    }

    const msg = obj.message && typeof obj.message === "object" ? object(obj.message) : null
    const usage = msg?.usage && typeof msg.usage === "object" ? object(msg.usage) : null
    if (!usage) continue

    const counts = {
      input: Math.max(0, Math.trunc(asNumber(usage.input_tokens) ?? 0)),
      output: Math.max(0, Math.trunc(asNumber(usage.output_tokens) ?? 0)),
      reasoning: 0,
      cacheRead: Math.max(0, Math.trunc(asNumber(usage.cache_read_input_tokens) ?? 0)),
      cacheWrite: Math.max(0, Math.trunc(asNumber(usage.cache_creation_input_tokens) ?? 0)),
    }
    if (tokenTotal(counts) === 0) continue

    const model = typeof msg?.model === "string" && msg.model ? msg.model : "claude"
    if (typeof msg?.id === "string" && msg.id) {
      byMessageId.set(msg.id, { model, counts })
    } else {
      anonymous.push({ model, counts })
    }
  }

  const totals = emptyTokenCounts()
  for (const item of [...byMessageId.values(), ...anonymous]) {
    addTokens(totals, item.counts)
    modelTotals.set(item.model, (modelTotals.get(item.model) ?? 0) + tokenTotal(item.counts))
  }
  if (tokenTotal(totals) === 0) return null

  let primaryModel = "claude"
  let best = -1
  for (const [m, n] of modelTotals.entries()) {
    if (n > best) {
      best = n
      primaryModel = m
    }
  }

  return {
    id: `claude:${sessionId}`,
    title: title || path.basename(filePath, ".jsonl"),
    harness: "Claude Code",
    model: { providerID: inferProviderFromModel(primaryModel, "anthropic"), id: primaryModel },
    tokens: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cache: { read: totals.cacheRead, write: totals.cacheWrite },
    },
    cost: 0,
    time: { updated },
  }
}

function extractCodexUsageObject(value: unknown) {
  const u = value && typeof value === "object" ? object(value) : null
  if (!u || typeof u !== "object") return null
  const input = Math.max(0, Math.trunc(asNumber(u.input_tokens) ?? 0))
  const output = Math.max(0, Math.trunc(asNumber(u.output_tokens) ?? 0))
  const cacheRead = Math.max(0, Math.trunc(asNumber(u.cached_input_tokens ?? u.cache_read_input_tokens) ?? 0))
  const reasoning = Math.max(0, Math.trunc(asNumber(u.reasoning_output_tokens) ?? 0))
  const counts = { input, output, reasoning, cacheRead, cacheWrite: 0 }
  return tokenTotal(counts) > 0 ? counts : null
}

function parseCodexFile(filePath: string, mtimeMs: number) {
  let raw
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  let sessionId = path.basename(filePath, ".jsonl")
  let title = ""
  let model = "codex"
  let updated = mtimeMs
  let cumulativeTotals: TokenCounts | null = null
  const summedTotals = emptyTokenCounts()

  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = object(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object") continue
    const ts = parseTimestampMs(obj.timestamp)
    if (ts !== null && ts > updated) updated = ts

    const payload = obj.payload && typeof obj.payload === "object" ? object(obj.payload) : null
    if (obj.type === "session_meta" && payload) {
      if (typeof payload.id === "string" && payload.id) sessionId = payload.id
      if (!title && typeof payload.cwd === "string" && payload.cwd) {
        title = truncateTitle(path.basename(payload.cwd))
      }
    }
    if (typeof payload?.model === "string" && payload.model) model = payload.model
    else if (typeof obj.model === "string" && obj.model) model = obj.model

    if (!title && obj.type === "response_item" && payload?.role === "user") {
      const text = extractTextContent(payload.content)
      if (text) title = truncateTitle(text)
    }

    const info = payload?.info && typeof payload.info === "object" ? object(payload.info) : null
    if (typeof info?.model === "string" && info.model) model = info.model

    const totalUsage = extractCodexUsageObject(info?.total_token_usage ?? obj.total_token_usage)
    if (totalUsage) {
      if (!cumulativeTotals || tokenTotal(totalUsage) >= tokenTotal(cumulativeTotals)) {
        cumulativeTotals = totalUsage
      }
      continue
    }

    const stepUsage = extractCodexUsageObject(
      info?.last_token_usage ?? payload?.usage ?? obj.usage ?? obj.token_count,
    )
    if (stepUsage) addTokens(summedTotals, stepUsage)
  }

  const totals = cumulativeTotals ?? summedTotals
  if (tokenTotal(totals) === 0) return null

  return {
    id: `codex:${sessionId}`,
    title: title || path.basename(filePath, ".jsonl"),
    harness: "Codex",
    model: { providerID: inferProviderFromModel(model, "openai"), id: model },
    tokens: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cache: { read: totals.cacheRead, write: totals.cacheWrite },
    },
    cost: 0,
    time: { updated },
  }
}

function parseGeminiCliFile(filePath: string, mtimeMs: number) {
  let raw
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  let data: Record<string, unknown>
  try {
    data = object(JSON.parse(raw))
  } catch {
    return null
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.messages)) return null

  const totals = emptyTokenCounts()
  const modelTotals = new Map<string, number>()
  let title = typeof data.summary === "string" ? truncateTitle(data.summary) : ""
  let updated = parseTimestampMs(data.lastUpdated ?? data.startTime) ?? mtimeMs

  for (const value of array(data.messages)) {
    const m = object(value)
    if (!m || typeof m !== "object") continue
    const ts = parseTimestampMs(m.timestamp)
    if (ts !== null && ts > updated) updated = ts
    if (!title && (m.type === "user" || m.role === "user")) {
      const text = extractTextContent(m.content)
      if (text) title = truncateTitle(text)
    }
    const tok = m.tokens && typeof m.tokens === "object" ? object(m.tokens) : null
    if (!tok) continue
    const counts = {
      input: Math.max(0, Math.trunc(asNumber(tok.input) ?? 0)),
      output: Math.max(0, Math.trunc(asNumber(tok.output) ?? 0)),
      reasoning: Math.max(0, Math.trunc(asNumber(tok.thoughts) ?? 0)),
      cacheRead: Math.max(0, Math.trunc(asNumber(tok.cached) ?? 0)),
      cacheWrite: 0,
    }
    if (tokenTotal(counts) === 0) continue
    addTokens(totals, counts)
    const model = typeof m.model === "string" && m.model ? m.model : "gemini"
    modelTotals.set(model, (modelTotals.get(model) ?? 0) + tokenTotal(counts))
  }

  if (tokenTotal(totals) === 0) return null

  let primaryModel = "gemini"
  let best = -1
  for (const [m, n] of modelTotals.entries()) {
    if (n > best) {
      best = n
      primaryModel = m
    }
  }

  const sessionId =
    typeof data.sessionId === "string" && data.sessionId ? data.sessionId : path.basename(filePath, ".json")

  return {
    id: `gemini:${sessionId}`,
    title: title || path.basename(filePath, ".json"),
    harness: "Gemini CLI",
    model: { providerID: inferProviderFromModel(primaryModel, "google"), id: primaryModel },
    tokens: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cache: { read: totals.cacheRead, write: totals.cacheWrite },
    },
    cost: 0,
    time: { updated },
  }
}

export function scanOtherHarnessSessions(options: { homeDir?: string; maxDepth?: number; maxFiles?: number } = {}) {
  const home = typeof options.homeDir === "string" && options.homeDir ? options.homeDir : os.homedir()
  if (!home) return []
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH
  const maxFiles = options.maxFiles ?? MAX_FILES_PER_HARNESS
  const sessions: NonNullable<ReturnType<typeof parseClaudeCodeFile>>[] = []

  const claudeRoot = path.join(home, ".claude", "projects")
  for (const f of walkBoundedFiles(claudeRoot, (_, name) => name.endsWith(".jsonl"), maxDepth, maxFiles)) {
    const parsed = parseClaudeCodeFile(f.filePath, f.mtimeMs)
    if (parsed) sessions.push(parsed)
  }

  const codexRoot = path.join(home, ".codex", "sessions")
  for (const f of walkBoundedFiles(codexRoot, (_, name) => name.endsWith(".jsonl"), maxDepth, maxFiles)) {
    const parsed = parseCodexFile(f.filePath, f.mtimeMs)
    if (parsed) sessions.push(parsed)
  }

  const geminiRoot = path.join(home, ".gemini", "tmp")
  for (const f of walkBoundedFiles(
    geminiRoot,
    (full, name) => name.endsWith(".json") && path.basename(path.dirname(full)) === "chats",
    maxDepth,
    maxFiles,
  )) {
    const parsed = parseGeminiCliFile(f.filePath, f.mtimeMs)
    if (parsed) sessions.push(parsed)
  }

  return sessions
}

const HARNESS_ORDER = ["OpenCode", "Claude Code", "Codex", "Gemini CLI"]

function sortHarnesses(set: Set<string>) {
  return Array.from(set).sort((a, b) => {
    const ia = HARNESS_ORDER.indexOf(a)
    const ib = HARNESS_ORDER.indexOf(b)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.localeCompare(b)
  })
}

export function aggregateTokenUsage(models: unknown, sessions: unknown) {
  const catalog = buildModelCatalog(models)
  const totals = emptyTokenCounts()
  const byModelMap = new Map<string, ModelRow>()
  const harnessSet = new Set<string>()
  const sessionRows: (Omit<ModelRow, "sessions"> & { id: string; title: string; harness: string; updated: number })[] = []
  let totalSessions = 0
  let estimatedApiUsd = 0
  let recordedCostUsd = 0

  if (Array.isArray(sessions)) {
    for (const value of array(sessions)) {
      const s = object(value)
      if (!s || typeof s !== "object") continue
      const tok = object(s.tokens)
      const tokens = {
        input: Math.max(0, Math.trunc(asNumber(tok?.input) ?? 0)),
        output: Math.max(0, Math.trunc(asNumber(tok?.output) ?? 0)),
        reasoning: Math.max(0, Math.trunc(asNumber(tok?.reasoning) ?? 0)),
        cacheRead: Math.max(0, Math.trunc(asNumber(field(tok.cache, "read")) ?? 0)),
        cacheWrite: Math.max(0, Math.trunc(asNumber(field(tok.cache, "write")) ?? 0)),
      }
      const recorded = asNumber(s.cost) ?? 0
      if (tokenTotal(tokens) === 0 && recorded <= 0) continue

      const id = typeof s.id === "string" ? s.id : ""
      const title = typeof s.title === "string" ? s.title.trim() : ""
      const harness = typeof s.harness === "string" && s.harness.trim() ? s.harness.trim() : "OpenCode"
      const model = object(s.model)
      const provider = (typeof model.providerID === "string" ? model.providerID : "unknown").toLowerCase()
      const modelId = typeof model.id === "string" ? model.id : "unknown"
      const updated = Math.trunc(asNumber(field(s.time, "updated") ?? field(s.time, "created")) ?? 0)

      const rates =
        catalog.get(`${provider}:${modelId}`) ?? catalog.get(modelId.toLowerCase()) ?? fallbackRates(modelId)
      const estRaw = estimateCostUsd(rates, tokens)
      const est = recorded > 0 ? Math.max(recorded, estRaw) : estRaw

      totalSessions += 1
      harnessSet.add(harness)
      addTokens(totals, tokens)
      estimatedApiUsd += est
      recordedCostUsd += recorded

      const modelKey = `${provider}\0${modelId}`
      let row = byModelMap.get(modelKey)
      if (!row) {
        row = {
          provider,
          modelId,
          sessions: 0,
          tokens: emptyTokenCounts(),
          estimatedApiUsd: 0,
          recordedCostUsd: 0,
        }
        byModelMap.set(modelKey, row)
      }
      row.sessions += 1
      addTokens(row.tokens, tokens)
      row.estimatedApiUsd += est
      row.recordedCostUsd += recorded

      sessionRows.push({
        id,
        title,
        harness,
        provider,
        modelId,
        updated,
        tokens,
        estimatedApiUsd: est,
        recordedCostUsd: recorded,
      })
    }
  }

  const byModel = Array.from(byModelMap.values()).sort(
    (a, b) => b.estimatedApiUsd - a.estimatedApiUsd || tokenTotal(b.tokens) - tokenTotal(a.tokens),
  )
  sessionRows.sort((a, b) => b.updated - a.updated)

  return {
    totalSessions,
    totals,
    estimatedApiUsd,
    recordedCostUsd,
    harnesses: sortHarnesses(harnessSet),
    byModel,
    sessions: sessionRows,
  }
}

/** An external agent's limits as an account of its own. Its provider is the agent's id, as its sessions' models have it. */
function agentAccount(value: unknown): [string, { id: string; usage: AccountUsage }] | null {
  const agent = object(value)
  if (typeof agent.id !== "string" || typeof agent.name !== "string") return null
  const status = object(agent.status)
  const credits = object(agent.credits)
  const usage: AccountUsage = {
    provider: agent.id,
    providerName: agent.name,
    label: "External agent",
    active: true,
    billing: "subscription",
    planType: typeof agent.plan === "string" ? agent.plan : typeof agent.subscription === "string" ? agent.subscription : "",
    planPrice: "",
    status:
      status.kind === "unsupported"
        ? { kind: "unsupported", reason: String(status.reason) }
        : status.kind === "error"
          ? { kind: "error", message: String(status.message) }
          : { kind: "ready" },
    windows: array(agent.windows).map((raw) => {
      const item = object(raw)
      return {
        label: String(item.label),
        percent: asNumber(item.percent) ?? 0,
        limited: item.limited === true,
        unlimited: false,
        remaining: null,
        limit: null,
        resetsAtMs: asNumber(item.resetsAtMs),
      }
    }),
    credits: agent.credits
      ? {
          remaining: asNumber(credits.remaining),
          used: asNumber(credits.used),
          limit: asNumber(credits.limit),
          currency: "USD",
          unit: typeof credits.unit === "string" ? credits.unit : null,
          unlimited: false,
        }
      : null,
    lifetimeUsd: null,
    lifetimeLabel: null,
  }
  return [agent.id, { id: agent.id, usage }]
}

function connectionKey(value: unknown) {
  const conn = object(value)
  if (!conn || typeof conn !== "object") return null
  if (conn.type === "credential") return `credential:${conn.id}`
  if (conn.type === "env") return `env:${conn.name}`
  return null
}

function unwrapData(value: unknown): unknown[] {
  if (Array.isArray(value)) return array(value)
  if (value && typeof value === "object" && Array.isArray(field(value, "data"))) return array(field(value, "data"))
  return []
}

export function createUsageController(options: UsageOptions) {
  const listIntegrations = options.listIntegrations
  const getActiveConnection = options.getActiveConnection
  const resolveConnection = options.resolveConnection
  const listModels = options.listModels
  const listSessions = options.listSessions
  const fetchImpl = options.fetch ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const homeDir = options.homeDir

  async function collectCredentials() {
    const integrations = unwrapData(await listIntegrations())
    const records: Credential[] = []

    await Promise.all(
      integrations.map(async (value) => {
        const item = object(value)
        if (!item || typeof item.id !== "string" || !Array.isArray(item.connections) || item.connections.length === 0) {
          return
        }
        const integrationID = item.id
        const connections = array(item.connections)
        const provider = integrationID.toLowerCase()
        let activeKey: string | null = null
        if (typeof getActiveConnection === "function") {
          try {
            activeKey = connectionKey(await getActiveConnection(integrationID))
          } catch {}
        }

        await Promise.all(
          connections.map(async (value) => {
            const rawConnection = object(value)
            const conn: Connection.Info | null = rawConnection.type === "credential" && typeof rawConnection.id === "string"
              && (rawConnection.method === "key" || rawConnection.method === "oauth" || rawConnection.method === "external")
              ? { type: "credential", id: rawConnection.id as Extract<Connection.Info, { type: "credential" }>["id"], label: typeof rawConnection.label === "string" ? rawConnection.label : rawConnection.id, method: rawConnection.method }
              : rawConnection.type === "env" && typeof rawConnection.name === "string"
                ? { type: "env", name: rawConnection.name }
                : null
            if (!conn) return
            const key = connectionKey(conn)
            const id = conn.type === "credential" ? conn.id : `${provider}:env:${conn.name}`
            const label =
              conn.type === "credential"
                ? String(conn.label ?? "").trim()
                : String(conn.name ?? "").trim()
            const active = activeKey !== null ? key === activeKey : connections.length === 1

            let resolved: Record<string, unknown> | null = null
            if (typeof resolveConnection === "function") {
              try {
                resolved = object(await resolveConnection(conn))
              } catch {}
            }

            const kind = resolved?.type ?? (conn.type === "credential" ? conn.method : "key")
            const isOAuth = kind === "oauth"
            const token =
              resolved?.type === "oauth"
                ? typeof resolved.access === "string"
                  ? resolved.access
                  : null
                : resolved?.type === "key"
                  ? typeof resolved.key === "string"
                    ? resolved.key
                    : null
                  : conn.type === "env" && typeof process.env[conn.name] === "string"
                    ? process.env[conn.name]
                    : null
            const metadata = object(resolved?.metadata)
            const clientId =
              typeof metadata.clientID === "string"
                ? metadata.clientID
                : typeof metadata.client_id === "string"
                  ? metadata.client_id
                  : null
            const accountId =
              typeof metadata.accountId === "string"
                ? metadata.accountId
                : typeof metadata.account_id === "string"
                  ? metadata.account_id
                  : typeof metadata.chatgpt_account_id === "string"
                    ? metadata.chatgpt_account_id
                    : null

            records.push({
              id,
              provider,
              label,
              active,
              isOAuth,
              token,
              refresh: typeof resolved?.refresh === "string" ? resolved.refresh : null,
              expires: asNumber(resolved?.expires) ?? 0,
              clientId,
              accountId,
              metadata,
            })
          }),
        )
      }),
    )

    records.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id))
    return records
  }

  async function snapshot(input: Record<string, unknown> = {}) {
    const includeTokens = input?.includeTokens !== false
    const includeOtherHarnesses = input?.includeOtherHarnesses === true

    const [creds, agents, tokens] = await Promise.all([
      collectCredentials(),
      // Without the agents plugin there is nothing to add.
      Promise.resolve()
        .then(() => options.listAgentUsage?.(input?.refreshAgents === true))
        .then((result) => array(object(result).agents))
        .catch(() => []),
      includeTokens
        ? (async () => {
            const [models, sessions] = await Promise.all([
              Promise.resolve()
                .then(() => listModels?.())
                .then(unwrapData)
                .catch(() => []),
              Promise.resolve()
                .then(() => listSessions?.())
                .then(unwrapData)
                .catch(() => []),
            ])
            const allSessions = includeOtherHarnesses
              ? [...sessions, ...scanOtherHarnessSessions({ homeDir })]
              : sessions
            return aggregateTokenUsage(models, allSessions)
          })()
        : Promise.resolve({
            totalSessions: 0,
            totals: emptyTokenCounts(),
            estimatedApiUsd: 0,
            recordedCostUsd: 0,
            harnesses: [],
            byModel: [],
            sessions: [],
          }),
    ])

    const counts = new Map<string, number>()
    for (const c of creds) {
      counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1)
    }

    const entries = await Promise.all(
      creds.map(async (cred): Promise<[string, { id: string; usage: AccountUsage }]> => {
        const sid = shortId(cred.id)
        const key = (counts.get(cred.provider) ?? 0) > 1 ? `${cred.provider}:${sid}` : cred.provider
        const defaults = defaultPlanAndPrice(cred.provider, cred.isOAuth)
        const pname = providerDisplayName(cred.provider)
        const usage: AccountUsage = {
          provider: cred.provider,
          providerName: pname,
          label: cred.label || pname,
          active: cred.active,
          billing: defaults.billing,
          planType: defaults.planType,
          planPrice: defaults.planPrice,
          status: { kind: "ready" },
          windows: [],
          credits: null,
          lifetimeUsd: null,
          lifetimeLabel: null,
        }
        await probeProvider(fetchImpl, now, cred, usage)
        return [key, { id: sid, usage }]
      }),
    )

    const accounts: Record<string, { id: string; usage: AccountUsage }> = Object.fromEntries(
      agents.map(agentAccount).filter((entry) => entry !== null),
    )
    for (const [key, entry] of entries) {
      accounts[key] = entry
    }

    return {
      accounts,
      tokens,
      fetchedAtMs: now(),
    }
  }

  function ping() {
    return { ok: true, version: VERSION }
  }

  return { snapshot, ping }
}

export default {
  id: "opencode-usage",
  async setup(ctx) {
    const controller = createUsageController({
      listIntegrations: () => ctx.integration.list(),
      getActiveConnection: (id) => ctx.integration.connection.active(id),
      resolveConnection: (conn) => ctx.integration.connection.resolve(conn),
      listModels: () => ctx.model.list(),
      listSessions: () => ctx.session.list({}),
      listAgentUsage: (refresh) => ctx.rpc(ACP_HARNESSES_RPC).usage({ refresh }),
    })

    const rpc = await ctx.rpc.register(
      {
        id: "usage",
        methods: {
          snapshot: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          ping: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
        },
        events: {},
      },
      {
        snapshot: async (input) => controller.snapshot(object(input)),
        ping: async () => controller.ping(),
      },
    )

    return async () => {
      await rpc.dispose()
    }
  },
} satisfies Plugin.Plugin
