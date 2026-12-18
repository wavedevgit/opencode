// OpenCode Usage & Token Analytics server plugin
// Zero external dependencies; read-only quota/balance & session token aggregation (zero user tokens spent).

const VERSION = "1.0.0"
const FETCH_TIMEOUT_MS = 6_000
const CONSOLE_TIMEOUT_MS = 15_000
const DEFAULT_CONSOLE_SERVER = "https://opencode.ai/console"
const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true }

/** Deterministic 8-char short ID derived from a credential ID (FNV-1a 32-bit hex). */
export function shortId(raw) {
  const bytes = new TextEncoder().encode(String(raw ?? ""))
  let h = 0x811c9dc5
  for (const b of bytes) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

export function parseTimestampMs(value) {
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

export function decodeJwtPayload(jwt) {
  if (typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
    const json = Buffer.from(padded, "base64").toString("utf8")
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

export function providerDisplayName(id) {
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

export function defaultPlanAndPrice(provider, isOAuth) {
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

export function refinePlanPrice(provider, rawPlan) {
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

async function fetchJson(fetchImpl, url, options = {}) {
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

async function refreshChatgptToken(fetchImpl, refreshToken, clientId) {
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
  if (!res.ok || typeof res.data?.access_token !== "string") return null
  return res.data.access_token
}

function consoleServerUrl(metadata) {
  const raw = typeof metadata?.server === "string" && metadata.server.trim() ? metadata.server.trim() : DEFAULT_CONSOLE_SERVER
  return raw.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, DEFAULT_CONSOLE_SERVER)
}

async function probeOpenCode(fetchImpl, cred, usage) {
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

  const goUsage = goRes.ok ? goRes.data?.usage : null
  if (goUsage && typeof goUsage === "object") {
    usage.planType = "OpenCode Go"
    usage.planPrice = "$10/mo"
    for (const [field, label] of [
      ["rolling", "5-hour rolling"],
      ["weekly", "Weekly"],
      ["monthly", "Monthly"],
    ]) {
      const m = goUsage[field]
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
    for (const b of budgetsRes.data) {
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
  }

  usage.status = { kind: "ready" }
}

async function probeOpenAIOAuth(fetchImpl, now, cred, usage) {
  let token = cred.token
  if (cred.expires > 0 && cred.expires <= now() + 30_000 && cred.refresh && cred.clientId) {
    const fresh = await refreshChatgptToken(fetchImpl, cred.refresh, cred.clientId)
    if (fresh) token = fresh
  }

  let accountId = cred.accountId
  const claims = decodeJwtPayload(token)
  const authClaims = claims?.["https://api.openai.com/auth"]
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

  const d = res.data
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
      const w = rl[key]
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
  if (d?.credits?.has_credits === true) {
    usage.credits = {
      remaining: asNumber(d.credits.balance),
      used: null,
      limit: null,
      currency: "USD",
      unit: null,
      unlimited: d.credits.unlimited === true,
    }
  }
  usage.status = { kind: "ready" }
}

async function probeProvider(fetchImpl, now, cred, usage) {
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
        const tier = profRes.data?.organization?.rate_limit_tier ?? profRes.data?.organization?.organization_type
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
      const d = usageRes.data
      for (const [key, label] of [
        ["five_hour", "5-hour window"],
        ["seven_day", "7-day window"],
        ["seven_day_opus", "7-day Opus"],
        ["seven_day_sonnet", "7-day Sonnet"],
      ]) {
        const w = d?.[key]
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
      if (d?.extra_usage?.is_enabled === true) {
        usage.credits = {
          remaining: null,
          used: asNumber(d.extra_usage.used_credits),
          limit: asNumber(d.extra_usage.monthly_limit),
          currency: "USD",
          unit: null,
          unlimited: false,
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
      const d = res.data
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
          const s = snaps[key]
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
      if (Array.isArray(res.data?.buckets)) {
        for (const b of res.data.buckets) {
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
        const total = asNumber(creditsRes.data?.data?.total_credits)
        const used = asNumber(creditsRes.data?.data?.total_usage)
        if (total !== null && used !== null) {
          usage.credits = {
            remaining: Math.max(0, total - used),
            used,
            limit: total,
            currency: "USD",
            unit: null,
            unlimited: false,
          }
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
      const k = keyRes.data?.data
      if (k && typeof k === "object") {
        usage.credits = {
          remaining: asNumber(k.limit_remaining),
          used: asNumber(k.usage),
          limit: asNumber(k.limit),
          currency: "USD",
          unit: null,
          unlimited: false,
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
      const first = Array.isArray(res.data?.balance_infos) ? res.data.balance_infos[0] : null
      if (first) {
        usage.credits = {
          remaining: asNumber(first.total_balance),
          used: null,
          limit: null,
          currency: typeof first.currency === "string" ? first.currency : "USD",
          unit: null,
          unlimited: false,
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
        remaining: asNumber(res.data?.data?.available_balance),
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
      const inner = res.data?.data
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
        remaining: asNumber(res.data?.current_point_balance),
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
      const lim = asNumber(res.data?.quota)
      const used = asNumber(res.data?.used) ?? 0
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
      if (Array.isArray(res.data?.data?.limits)) {
        for (const item of res.data.data.limits) {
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
      if (Array.isArray(res.data?.model_remains)) {
        for (const m of res.data.model_remains) {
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
        remaining: asNumber(res.data?.usd_balance ?? res.data?.balance),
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
      const sub = res.data?.subscription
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
      usage.credits = {
        remaining: asNumber(res.data?.balance),
        used: asNumber(res.data?.total_used),
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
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
      usage.credits = {
        remaining: asNumber(res.data?.balance ?? res.data?.credits),
        used: null,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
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
      const raw = asNumber(res.data?.credit_balance)
      usage.credits = {
        remaining: raw !== null ? raw / 10_000 : null,
        used: null,
        limit: null,
        currency: "USD",
        unit: null,
        unlimited: false,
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

function fallbackRates(modelId) {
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

function buildModelCatalog(models) {
  const map = new Map()
  if (!Array.isArray(models)) return map
  for (const m of models) {
    if (!m || typeof m.id !== "string") continue
    const provider = typeof m.providerID === "string" ? m.providerID : ""
    const cost = Array.isArray(m.cost) ? m.cost[0] : m.cost
    if (!cost || typeof cost !== "object") continue
    const input = asNumber(cost.input) ?? 0
    const output = asNumber(cost.output) ?? 0
    if (input <= 0 && output <= 0) continue
    const rates = {
      input,
      output,
      cacheRead: asNumber(cost.cache?.read) ?? input * 0.1,
      cacheWrite: asNumber(cost.cache?.write) ?? input * 1.25,
    }
    if (provider) {
      map.set(`${provider.toLowerCase()}:${m.id}`, rates)
    }
    const lowerId = m.id.toLowerCase()
    if (!map.has(lowerId)) map.set(lowerId, rates)
  }
  return map
}

function estimateCostUsd(rates, tokens) {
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

function tokenTotal(t) {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
}

function addTokens(dst, src) {
  dst.input += src.input
  dst.output += src.output
  dst.reasoning += src.reasoning
  dst.cacheRead += src.cacheRead
  dst.cacheWrite += src.cacheWrite
}

export function aggregateTokenUsage(models, sessions) {
  const catalog = buildModelCatalog(models)
  const totals = emptyTokenCounts()
  const byModelMap = new Map()
  const sessionRows = []
  let totalSessions = 0
  let estimatedApiUsd = 0
  let recordedCostUsd = 0

  if (Array.isArray(sessions)) {
    for (const s of sessions) {
      if (!s || typeof s !== "object") continue
      const tok = s.tokens
      const tokens = {
        input: Math.max(0, Math.trunc(asNumber(tok?.input) ?? 0)),
        output: Math.max(0, Math.trunc(asNumber(tok?.output) ?? 0)),
        reasoning: Math.max(0, Math.trunc(asNumber(tok?.reasoning) ?? 0)),
        cacheRead: Math.max(0, Math.trunc(asNumber(tok?.cache?.read) ?? 0)),
        cacheWrite: Math.max(0, Math.trunc(asNumber(tok?.cache?.write) ?? 0)),
      }
      const recorded = asNumber(s.cost) ?? 0
      if (tokenTotal(tokens) === 0 && recorded <= 0) continue

      const id = typeof s.id === "string" ? s.id : ""
      const title = typeof s.title === "string" ? s.title.trim() : ""
      const provider = (typeof s.model?.providerID === "string" ? s.model.providerID : "unknown").toLowerCase()
      const modelId = typeof s.model?.id === "string" ? s.model.id : "unknown"
      const updated = Math.trunc(asNumber(s.time?.updated ?? s.time?.created) ?? 0)

      const rates =
        catalog.get(`${provider}:${modelId}`) ?? catalog.get(modelId.toLowerCase()) ?? fallbackRates(modelId)
      const estRaw = estimateCostUsd(rates, tokens)
      const est = recorded > 0 ? Math.max(recorded, estRaw) : estRaw

      totalSessions += 1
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
    byModel,
    sessions: sessionRows,
  }
}

function connectionKey(conn) {
  if (!conn || typeof conn !== "object") return null
  if (conn.type === "credential") return `credential:${conn.id}`
  if (conn.type === "env") return `env:${conn.name}`
  return null
}

function unwrapData(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object" && Array.isArray(value.data)) return value.data
  return []
}

export function createUsageController(options) {
  const listIntegrations = options.listIntegrations
  const getActiveConnection = options.getActiveConnection
  const resolveConnection = options.resolveConnection
  const listModels = options.listModels
  const listSessions = options.listSessions
  const fetchImpl = options.fetch ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())

  async function collectCredentials() {
    const integrations = unwrapData(await listIntegrations())
    const records = []

    await Promise.all(
      integrations.map(async (item) => {
        if (!item || typeof item.id !== "string" || !Array.isArray(item.connections) || item.connections.length === 0) {
          return
        }
        const provider = item.id.toLowerCase()
        let activeKey = null
        if (typeof getActiveConnection === "function") {
          try {
            activeKey = connectionKey(await getActiveConnection(item.id))
          } catch {}
        }

        await Promise.all(
          item.connections.map(async (conn) => {
            const key = connectionKey(conn)
            const id = conn.type === "credential" ? conn.id : `${provider}:env:${conn.name}`
            const label =
              conn.type === "credential"
                ? String(conn.label ?? "").trim()
                : String(conn.name ?? "").trim()
            const active = activeKey !== null ? key === activeKey : item.connections.length === 1

            let resolved = null
            if (typeof resolveConnection === "function") {
              try {
                resolved = await resolveConnection(conn)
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
            const metadata = resolved?.metadata && typeof resolved.metadata === "object" ? resolved.metadata : {}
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

  async function snapshot(input = {}) {
    const includeTokens = input?.includeTokens !== false

    const [creds, tokens] = await Promise.all([
      collectCredentials(),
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
            return aggregateTokenUsage(models, sessions)
          })()
        : Promise.resolve({
            totalSessions: 0,
            totals: emptyTokenCounts(),
            estimatedApiUsd: 0,
            recordedCostUsd: 0,
            byModel: [],
            sessions: [],
          }),
    ])

    const counts = new Map()
    for (const c of creds) {
      counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1)
    }

    const entries = await Promise.all(
      creds.map(async (cred) => {
        const sid = shortId(cred.id)
        const key = (counts.get(cred.provider) ?? 0) > 1 ? `${cred.provider}:${sid}` : cred.provider
        const defaults = defaultPlanAndPrice(cred.provider, cred.isOAuth)
        const pname = providerDisplayName(cred.provider)
        const usage = {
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
        }
        await probeProvider(fetchImpl, now, cred, usage)
        return [key, { id: sid, usage }]
      }),
    )

    const accounts = {}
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
        snapshot: async (input) => controller.snapshot(input),
        ping: async () => controller.ping(),
      },
    )

    return async () => {
      await rpc.dispose()
    }
  },
}
