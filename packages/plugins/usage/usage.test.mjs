import assert from "node:assert/strict"
import { describe, test } from "node:test"
import plugin, {
  aggregateTokenUsage,
  createUsageController,
  decodeJwtPayload,
  parseTimestampMs,
  refinePlanPrice,
  shortId,
} from "./opencode-usage.js"

function makeJsonResponse(body, status = 200) {
  return {
    status,
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body)
    },
  }
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

describe("opencode-usage plugin", () => {
  test("shortId, parseTimestampMs, decodeJwtPayload, and refinePlanPrice", () => {
    assert.equal(shortId("cred_abc123").length, 8)
    assert.equal(shortId("cred_abc123"), shortId("cred_abc123"))
    assert.notEqual(shortId("cred_1"), shortId("cred_2"))

    assert.equal(parseTimestampMs(1_700_000_000), 1_700_000_000_000)
    assert.equal(parseTimestampMs(1_700_000_000_000), 1_700_000_000_000)
    assert.equal(parseTimestampMs("1700000000"), 1_700_000_000_000)
    assert.equal(parseTimestampMs("2026-12-18T18:00:00.000Z"), Date.parse("2026-12-18T18:00:00.000Z"))
    assert.equal(parseTimestampMs("not-a-date"), null)

    const jwt = makeFakeJwt({
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct_42",
      },
    })
    assert.equal(decodeJwtPayload(jwt)?.["https://api.openai.com/auth"]?.chatgpt_plan_type, "plus")
    assert.equal(decodeJwtPayload("bad-token"), null)

    assert.deepEqual(refinePlanPrice("anthropic", "default_claude_max_20x"), {
      planType: "Claude Max 20x",
      planPrice: "$200/mo",
    })
    assert.deepEqual(refinePlanPrice("openai", "pro"), {
      planType: "ChatGPT Pro",
      planPrice: "$200/mo",
    })
    assert.deepEqual(refinePlanPrice("github-copilot", "pro_plus"), {
      planType: "Copilot Pro+",
      planPrice: "$39/mo",
    })
  })

  test("snapshot fetches multi-provider quotas, balances, and unavailability reasons in parallel", async () => {
    const openaiJwt = makeFakeJwt({
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct_openai",
      },
    })

    const fetchedUrls = []
    const fakeFetch = async (url, init) => {
      fetchedUrls.push({ url, headers: init?.headers ?? {} })
      if (url === "https://api.anthropic.com/api/oauth/profile") {
        return makeJsonResponse({ organization: { rate_limit_tier: "claude_max_20x" } })
      }
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        return makeJsonResponse({
          five_hour: { utilization: 42.5, resets_at: "2026-12-18T22:00:00Z" },
          seven_day: { utilization: 18.0, resets_at: "2026-12-24T00:00:00Z" },
          extra_usage: { is_enabled: true, used_credits: 12.5, monthly_limit: 50 },
        })
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        assert.equal(init?.headers?.["ChatGPT-Account-Id"], "acct_openai")
        return makeJsonResponse({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 65, limit_window_seconds: 18_000, reset_at: 1_800_000_000 },
            secondary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: 1_800_500_000 },
          },
          credits: { has_credits: true, balance: 25.5, unlimited: false },
        })
      }
      if (url === "https://openrouter.ai/api/v1/credits") {
        return makeJsonResponse({ data: { total_credits: 100, total_usage: 32.25 } })
      }
      if (url === "https://opencode.ai/console/api/policies/current-budgets") {
        return makeJsonResponse([{ ruleID: "r1", limitDollars: 50, spentDollars: 12 }])
      }
      if (url === "https://opencode.ai/zen/go/v1/usage") {
        return makeJsonResponse({
          usage: {
            rolling: { status: "ok", percent: 33, resetsAt: "2026-12-18T23:00:00Z" },
            weekly: { status: "ok", percent: 15, resetsAt: "2026-12-25T00:00:00Z" },
            monthly: { status: "rate-limited", percent: 100, resetsAt: "2027-01-01T00:00:00Z" },
          },
        })
      }
      return makeJsonResponse({ error: "not found" }, 404)
    }

    const credsById = {
      cred_claude_oauth: { type: "oauth", access: "tok_claude" },
      cred_claude_key: { type: "key", key: "sk-ant-123" },
      cred_openai_oauth: { type: "oauth", access: openaiJwt },
      cred_openrouter: { type: "key", key: "sk-or-123" },
      cred_opencode: { type: "oauth", access: "tok_oc", metadata: { orgID: "org_1", orgName: "Acme" } },
    }

    const controller = createUsageController({
      fetch: fakeFetch,
      now: () => 1_750_000_000_000,
      listIntegrations: async () => ({
        data: [
          {
            id: "anthropic",
            connections: [
              { type: "credential", id: "cred_claude_oauth", label: "Work", method: "oauth" },
              { type: "credential", id: "cred_claude_key", label: "API Key", method: "key" },
            ],
          },
          {
            id: "openai",
            connections: [{ type: "credential", id: "cred_openai_oauth", label: "Personal", method: "oauth" }],
          },
          {
            id: "openrouter",
            connections: [{ type: "credential", id: "cred_openrouter", label: "Main", method: "key" }],
          },
          {
            id: "opencode",
            connections: [{ type: "credential", id: "cred_opencode", label: "Console", method: "oauth" }],
          },
        ],
      }),
      getActiveConnection: async (id) => {
        if (id === "anthropic") return { type: "credential", id: "cred_claude_oauth" }
        return null
      },
      resolveConnection: async (conn) => credsById[conn.id],
      listModels: async () => ({ data: [] }),
      listSessions: async () => ({ data: [] }),
    })

    assert.deepEqual(controller.ping(), { ok: true, version: "1.0.0" })

    const snap = await controller.snapshot({ includeTokens: true })
    assert.equal(snap.fetchedAtMs, 1_750_000_000_000)

    // Multi-account provider keys are disambiguated with :<shortId>
    const claudeOAuthKey = `anthropic:${shortId("cred_claude_oauth")}`
    const claudeKeyKey = `anthropic:${shortId("cred_claude_key")}`
    assert.ok(snap.accounts[claudeOAuthKey])
    assert.ok(snap.accounts[claudeKeyKey])

    const claudeOAuth = snap.accounts[claudeOAuthKey].usage
    assert.equal(claudeOAuth.active, true)
    assert.equal(claudeOAuth.planType, "Claude Max 20x")
    assert.equal(claudeOAuth.planPrice, "$200/mo")
    assert.equal(claudeOAuth.status.kind, "ready")
    assert.equal(claudeOAuth.windows.length, 2)
    assert.equal(claudeOAuth.windows[0].label, "5-hour window")
    assert.equal(claudeOAuth.windows[0].percent, 42.5)
    assert.equal(claudeOAuth.credits?.used, 12.5)
    assert.equal(claudeOAuth.credits?.limit, 50)

    const claudeKey = snap.accounts[claudeKeyKey].usage
    assert.equal(claudeKey.active, false)
    assert.equal(claudeKey.status.kind, "unsupported")
    assert.match(claudeKey.status.reason, /API keys don't include subscription usage limits/)

    const openai = snap.accounts.openai.usage
    assert.equal(openai.planType, "ChatGPT Plus")
    assert.equal(openai.planPrice, "$20/mo")
    assert.equal(openai.windows.length, 2)
    assert.equal(openai.windows[0].label, "5-hour window")
    assert.equal(openai.windows[1].label, "Weekly window")
    assert.equal(openai.credits?.remaining, 25.5)

    const openrouter = snap.accounts.openrouter.usage
    assert.equal(openrouter.billing, "top_up")
    assert.equal(openrouter.credits?.remaining, 67.75)
    assert.equal(openrouter.credits?.used, 32.25)
    assert.equal(openrouter.credits?.limit, 100)

    const opencode = snap.accounts.opencode.usage
    assert.equal(opencode.planType, "OpenCode Go")
    assert.equal(opencode.planPrice, "$10/mo")
    assert.equal(opencode.windows.length, 3)
    assert.equal(opencode.windows[2].limited, true)
    assert.equal(opencode.credits?.remaining, 38)
    assert.equal(opencode.credits?.limit, 50)
  })

  test("aggregateTokenUsage computes API pricing and sorts models & sessions", () => {
    const models = [
      {
        id: "claude-sonnet-4-5",
        providerID: "anthropic",
        cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
      },
    ]
    const sessions = [
      {
        id: "ses_old",
        title: "Older session",
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 1_000_000, output: 100_000, reasoning: 0, cache: { read: 500_000, write: 0 } },
        cost: 0,
        time: { updated: 1000 },
      },
      {
        id: "ses_new",
        title: "Newer session",
        model: { providerID: "openai", id: "gpt-5" },
        tokens: { input: 2_000_000, output: 500_000, reasoning: 100_000, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { updated: 2000 },
      },
      {
        id: "ses_empty",
        title: "Empty",
        model: { providerID: "openai", id: "gpt-5" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { updated: 3000 },
      },
    ]

    const summary = aggregateTokenUsage(models, sessions)
    assert.equal(summary.totalSessions, 2)
    assert.equal(summary.totals.input, 3_000_000)
    assert.equal(summary.totals.output, 600_000)
    assert.equal(summary.totals.reasoning, 100_000)
    assert.equal(summary.totals.cacheRead, 500_000)
    // gpt-5: 2*1.25 + 0.6*10 = 8.5; sonnet: 1*3 + 0.1*15 + 0.5*0.3 = 4.65
    assert.ok(Math.abs(summary.estimatedApiUsd - 13.15) < 1e-6)
    assert.equal(summary.byModel[0].modelId, "gpt-5")
    assert.equal(summary.byModel[1].modelId, "claude-sonnet-4-5")
    assert.equal(summary.sessions[0].id, "ses_new")
    assert.equal(summary.sessions[1].id, "ses_old")
  })

  test("plugin setup registers usage RPC only and never registers any AI tool", async () => {
    let registeredDef = null
    let registeredHandlers = null
    let disposed = false
    let toolTouched = false

    const ctx = {
      integration: {
        list: async () => ({ data: [] }),
        connection: { active: async () => null, resolve: async () => null },
      },
      model: { list: async () => ({ data: [] }) },
      session: { list: async () => ({ data: [] }) },
      tool: {
        transform: () => {
          toolTouched = true
        },
      },
      rpc: {
        register: async (def, handlers) => {
          registeredDef = def
          registeredHandlers = handlers
          return {
            dispose: async () => {
              disposed = true
            },
          }
        },
      },
    }

    assert.equal(plugin.id, "opencode-usage")
    const cleanup = await plugin.setup(ctx)
    assert.equal(toolTouched, false)
    assert.equal(registeredDef.id, "usage")
    assert.deepEqual(Object.keys(registeredDef.methods).sort(), ["ping", "snapshot"])
    assert.deepEqual(await registeredHandlers.ping({}), { ok: true, version: "1.0.0" })

    const snap = await registeredHandlers.snapshot({ includeTokens: false })
    assert.deepEqual(snap.accounts, {})
    assert.equal(snap.tokens.totalSessions, 0)

    await cleanup()
    assert.equal(disposed, true)
  })
})
