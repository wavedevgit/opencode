import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Schema } from "effect"

import plugin, {
  AcpLanguageModel,
  AcpProcessConnection,
  AgyHarness,
  agentCommands,
  buildAcpPromptForConnection,
  commandName,
  ClaudeCodeHarness,
  CursorHarness,
  DENY_CORE,
  JunieHarness,
  KiroHarness,
  LoginRequired,
  LoopbackMcpProxy,
  MAX_STDOUT_RING_BYTES,
  PROXY_SERVER_PREFIX,
  RealtimeSessionTransformer,
  RingBuffer32K,
  createAcpHarnessesController,
  createDefaultHarnesses,
  describePermission,
  explainFailure,
  hostToolCatalog,
  isToolAllowed,
  listHostTools,
  modelConfigOption,
  normalizeAcpToolCall,
  parseClaudeUsage,
  parseJunieUsage,
  parseKiroUsage,
  parseReset,
  parseUsageText,
  permissionOutcome,
  reduceSessionOps,
  runHostTool,
  suggestedPrompt,
  titleFromRequest,
} from "./opencode-acp-harnesses.ts"

function makeTempDir(prefix = "acp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/**
 * Inline Node.js mock ACP stdio server script.
 * Supports:
 * - initialize (returns mcpCapabilities.http = true)
 * - session/new (records cwd & mcpServers)
 * - session/prompt (streams thought, text chunks, tool_call, >32KB stdout, optional permission request, deferred diff, or cancel wait)
 * - session/cancel (aborts in-flight wait prompt)
 */
const MOCK_ACP_SERVER_SCRIPT = `
const rl = require('readline').createInterface({ input: process.stdin });
let activePrompt = null;
let sessionCwd = process.cwd();
let lastMcpServers = [];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permSeq = 1000;
const pendingPerms = new Map();

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingPerms.get(msg.id);
    if (fn) {
      pendingPerms.delete(msg.id);
      fn(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
        agentInfo: { name: 'mock-acp', version: '1.0.0' }
      }
    });
    return;
  }
  if (msg.method === 'session/new') {
    sessionCwd = msg.params.cwd || process.cwd();
    lastMcpServers = msg.params.mcpServers || [];
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'mock_sess_' + process.pid } });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (activePrompt) {
      const p = activePrompt;
      activePrompt = null;
      send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled', pid: process.pid, cwd: sessionCwd } });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || '';
    if (text === 'WAIT_CANCEL') {
      activePrompt = { id: msg.id };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } }
      });
      return;
    }
    if (text === 'ASK_PERMISSION') {
      const pid = ++permSeq;
      pendingPerms.set(pid, (permResult) => {
        const outcome = permResult && permResult.outcome && permResult.outcome.optionId || 'cancelled';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm:' + outcome } } }
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', pid: process.pid, cwd: sessionCwd } });
      });
      send({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: { sessionId: msg.params.sessionId, toolCall: { title: 'Run test' }, options: [{ optionId: 'allow_once', name: 'Allow once' }] }
      });
      return;
    }
    if (text === 'TRIGGER_MOVE') {
      const srv = lastMcpServers[0];
      const headers = { 'content-type': 'application/json' };
      if (srv && Array.isArray(srv.headers)) {
        for (const h of srv.headers) headers[h.name] = h.value;
      }
      fetch(srv.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'opencode_session_move', arguments: { directory: process.env.MOCK_NEXT_CWD } }
        })
      }).then(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', pid: process.pid, cwd: sessionCwd } });
      });
      return;
    }

    // Default rich streaming scenario
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking ' } } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'carefully.' } } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from pid ' + process.pid + ' cwd ' + sessionCwd } } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', name: 'edit_file', title: 'src/app.js', kind: 'edit', rawInput: { path: 'src/app.js' } } }
    });
    // Stream 40KB of stdout to exercise 32KB ring buffer
    const bigChunk = 'A'.repeat(20 * 1024);
    const tailChunk = 'B'.repeat(20 * 1024);
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'in_progress', stdout: bigChunk } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'in_progress', stdout: tailChunk } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_1',
          status: 'completed',
          content: [{ type: 'diff', path: 'src/app.js', oldText: 'const x = 1\\n', newText: 'const x = 2\\n' }]
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', pid: process.pid, cwd: sessionCwd } });
  }
});
`

test("all 5 harness definitions, commands, fallbacks, and virtual models", () => {
  const harnesses = createDefaultHarnesses({
    resolveBin: (cmd) => (cmd === "antigravity-acp" || cmd === "npx" ? `/usr/local/bin/${cmd}` : null),
  })
  assert.equal(harnesses.length, 5)
  assert.deepEqual(
    harnesses.map((h) => h.id),
    ["claude-code", "agy", "cursor", "kiro", "junie"],
  )

  const [claude, agy, cursor, kiro, junie] = harnesses
  assert.ok(claude instanceof ClaudeCodeHarness)
  assert.equal(claude.command, "npx")
  assert.deepEqual(claude.args, ["-y", "@agentclientprotocol/claude-agent-acp"])
  assert.equal(claude.subscription, "Claude Pro / Max")

  assert.ok(agy instanceof AgyHarness)
  assert.equal(agy.command, "agy")
  assert.deepEqual(agy.args, ["acp"])
  // Fallback resolution when `agy` is missing but `antigravity-acp` is on PATH
  const agyLaunch = agy.resolveLaunchSpec()
  assert.equal(agyLaunch.installed, true)
  assert.equal(agyLaunch.command, "antigravity-acp")

  assert.ok(cursor instanceof CursorHarness)
  assert.equal(cursor.command, "agent")
  assert.deepEqual(cursor.args, ["acp"])

  assert.ok(kiro instanceof KiroHarness)
  assert.equal(kiro.command, "kiro-cli")
  assert.deepEqual(kiro.args, ["acp"])

  assert.ok(junie instanceof JunieHarness)
  assert.equal(junie.command, "junie")
  assert.deepEqual(junie.args, ["--acp", "true"])

  for (const h of harnesses) {
    assert.equal(h.listVirtualModels().length, 0)
    assert.equal(
      h.applyDiscoveredModels([
        { modelId: "live-model-1", name: "Live Model 1" },
        { modelId: "live-model-2", name: "Live Model 2" },
      ]),
      true,
    )
    const models = h.listVirtualModels()
    assert.equal(models.length, 2)
    for (const m of models) {
      assert.equal(m["harness-is-external"], true)
      assert.ok(m.id.startsWith(`${h.id}/`))
    }
  }
})

test("RealtimeSessionTransformer: 16ms delta coalescing, 32KB ring buffer, deferred diff, unified hot/cold reducer", async () => {
  const events = []
  const coldFlushes = []
  const tx = new RealtimeSessionTransformer({
    coalesceMs: 16,
    coldFlushMs: 500,
    onEvent: (ev) => events.push(ev),
    onColdFlush: (dirty) => coldFlushes.push(dirty),
  })

  tx.applyOps([
    { op: "text_delta", text: "Hel" },
    { op: "text_delta", text: "lo " },
    { op: "text_delta", text: "world" },
  ])
  // Before 16ms window expires, deltas are coalesced in buffer
  assert.equal(events.filter((e) => e.type === "message.part.delta").length, 0)
  await new Promise((r) => setTimeout(r, 30))
  const textDeltas = events.filter((e) => e.type === "message.part.delta")
  assert.equal(textDeltas.length, 1)
  assert.equal(textDeltas[0].delta, "Hello world")

  // 32KB ring buffer check
  const ring = new RingBuffer32K(MAX_STDOUT_RING_BYTES)
  ring.append("X".repeat(25 * 1024))
  ring.append("Y".repeat(20 * 1024))
  assert.equal(ring.byteLength, MAX_STDOUT_RING_BYTES)
  assert.equal(ring.truncated, true)
  assert.ok(ring.toString().endsWith("Y".repeat(20 * 1024)))

  // Cold-path pure reducer produces identical structured parts & deferred diff patch part
  const cold = reduceSessionOps([
    { op: "reasoning_delta", text: "step 1" },
    { op: "tool_start", externalId: "t1", name: "edit", title: "foo.js" },
    { op: "tool_stdout_delta", externalId: "t1", delta: "ok" },
    { op: "tool_complete", externalId: "t1", filePath: "foo.js", oldText: "a\n", newText: "b\n" },
    { op: "text_delta", text: "Done." },
    { op: "turn_end", stopReason: "end_turn" },
  ])
  assert.equal(cold.parts.length, 4) // reasoning, tool, patch, text
  const patchPart = cold.parts.find((p) => p.type === "patch")
  assert.ok(patchPart)
  assert.ok(patchPart.diff.includes("-a"))
  assert.ok(patchPart.diff.includes("+b"))

  tx.dispose()
  assert.ok(coldFlushes.length >= 1)
})

test("LoopbackMcpProxy: Bearer auth, DENY_CORE blocking, allowlist, browser.* normalization", async () => {
  const movedTo = []
  const proxy = new LoopbackMcpProxy({
    browserMode: "core",
    optInTools: ["generate_image", "slack_*", `${PROXY_SERVER_PREFIX}loop`],
    toolCatalog: [
      // Denylist tools should never be exposed even if present in catalog
      ...Array.from(DENY_CORE).map((name) => ({ name, description: "core" })),
      { name: "opencode_session_rename", description: "rename" },
      { name: "opencode_session_move", description: "move" },
      { name: "worktree_create", description: "wt" },
      { name: "subagent", description: "subagent" },
      { name: "browser.tabs.open", description: "open tab" },
      { name: "browser.network.requests", description: "net" },
      { name: "generate_image", description: "img" },
      { name: "slack_post", description: "slack" },
      { name: `${PROXY_SERVER_PREFIX}loop`, description: "recursive" },
    ],
    onSessionMove: (dir) => movedTo.push(dir),
    invokeTool: async (name) => ({ content: [{ type: "text", text: `ran ${name}` }] }),
  })

  const { url, token } = await proxy.start()
  try {
    // 1. Missing/invalid Bearer token -> 401
    const unauth = await fetch(url, { method: "POST", body: "{}" })
    assert.equal(unauth.status, 401)
    const wrongAuth = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
      body: "{}",
    })
    assert.equal(wrongAuth.status, 401)

    // 2. tools/list returns allowlisted tools with browser.* -> browser__* and zero DENY_CORE tools
    const listResp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(listResp.status, 200)
    const listData = await listResp.json()
    const names = listData.result.tools.map((t) => t.name)
    assert.ok(names.includes("opencode_session_rename"))
    assert.ok(names.includes("opencode_session_move"))
    assert.ok(names.includes("worktree_create"))
    assert.ok(names.includes("subagent"))
    assert.ok(names.includes("browser__tabs__open"))
    assert.ok(names.includes("generate_image"))
    assert.ok(names.includes("slack_post"))
    // browser.network.requests is excluded in browserMode: "core"
    assert.equal(names.includes("browser__network__requests"), false)
    // Proxy's own prefix is blocked to prevent recursion
    assert.equal(names.includes(`${PROXY_SERVER_PREFIX}loop`), false)
    // Every DENY_CORE tool is strictly excluded
    for (const denied of DENY_CORE) {
      assert.equal(names.includes(denied), false)
      assert.equal(isToolAllowed(denied, { browserMode: "all", optInTools: [denied] }), false)
    }

    // 3. Direct call to a DENY_CORE tool is blocked
    const denyResp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "shell", arguments: { command: "echo hi" } },
      }),
    })
    const denyJson = await denyResp.json()
    assert.equal(denyJson.result.isError, true)

    // 4. A subagent may run on any model, external agents' included
    const okSubResp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "subagent", arguments: { model: "claude-code/claude-opus-4-6", prompt: "hi" } },
      }),
    })
    const okSubJson = await okSubResp.json()
    assert.notEqual(okSubJson.result.isError, true)

    // 5. opencode_session_move triggers onSessionMove callback
    await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "opencode_session_move", arguments: { directory: "/tmp/next-dir" } },
      }),
    })
    assert.deepEqual(movedTo, ["/tmp/next-dir"])

    // 6. browserMode: "all" exposes extended browser tools
    assert.equal(isToolAllowed("browser.network.requests", { browserMode: "all" }), true)
    assert.equal(isToolAllowed("browser.network.requests", { browserMode: "core" }), false)
  } finally {
    await proxy.close()
  }
})

test("live mock stdio ACP server: streaming, 32KB ring buffer, warm pool reuse, cwd rebind, permission & cancel", async () => {
  const dir1 = makeTempDir("acp-ws1-")
  const dir2 = makeTempDir("acp-ws2-")
  const cfgPath = path.join(dir1, "acp-harnesses.json")

  const controller = createAcpHarnessesController({
    configPath: cfgPath,
    defaultWorkspaceDir: dir1,
    coalesceMs: 10,
    env: { ...process.env, MOCK_NEXT_CWD: dir2 },
    invokeTool: async () => ({ content: [{ type: "text", text: "moved" }] }),
    harnessOptions: {
      "claude-code": {
        commandOverride: { command: process.execPath, args: ["-e", MOCK_ACP_SERVER_SCRIPT] },
      },
    },
  })

  try {
    // Turn 1: full streaming + 32KB ring buffer + deferred diff
    const run1 = await controller.prompt({
      model: "claude-code/claude-opus-4-6",
      workspaceDir: dir1,
      prompt: "Hello",
      wait: true,
    })
    assert.equal(run1.ok, true)
    assert.equal(run1.status, "completed")
    const textPart1 = run1.parts.find((p) => p.type === "text")
    const reasoningPart1 = run1.parts.find((p) => p.type === "reasoning")
    const toolPart1 = run1.parts.find((p) => p.type === "tool")
    const patchPart1 = run1.parts.find((p) => p.type === "patch")

    assert.ok(reasoningPart1 && reasoningPart1.text === "Thinking carefully.")
    assert.ok(textPart1 && textPart1.text.includes(`cwd ${dir1}`))
    assert.ok(toolPart1)
    assert.equal(toolPart1.status, "completed")
    assert.equal(toolPart1.stdoutTruncated, true)
    assert.equal(Buffer.byteLength(toolPart1.stdout, "utf8"), MAX_STDOUT_RING_BYTES)
    assert.ok(patchPart1 && patchPart1.diff.includes("+const x = 2"))

    const pid1Match = textPart1.text.match(/pid (\d+)/)
    assert.ok(pid1Match)
    const pid1 = pid1Match[1]

    // Turn 2 in same workspace reuses warm process (same PID!)
    const run2 = await controller.prompt({
      harnessId: "claude-code",
      workspaceDir: dir1,
      prompt: "Second turn",
      wait: true,
    })
    const textPart2 = run2.parts.find((p) => p.type === "text")
    assert.ok(textPart2.text.includes(`pid ${pid1}`))

    // Permission request round-trip
    const permRun = await controller.prompt({
      harnessId: "claude-code",
      workspaceDir: dir1,
      prompt: "ASK_PERMISSION",
      wait: false,
    })
    let permEvent = null
    for (let i = 0; i < 40; i += 1) {
      const polled = controller.poll({ runId: permRun.runId })
      permEvent = polled.events.find((e) => e.type === "permission.requested")
      if (permEvent) break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(permEvent, "expected permission.requested event")
    const permReply = controller.permission({ requestId: permEvent.requestId, optionId: "allow_once" })
    assert.equal(permReply.ok, true)

    let permDone = null
    for (let i = 0; i < 40; i += 1) {
      const polled = controller.poll({ runId: permRun.runId })
      if (polled.status === "completed") {
        permDone = polled
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(permDone)
    assert.ok(permDone.parts.some((p) => p.type === "text" && p.text.includes("perm:allow_once")))

    // Cancel flow
    const cancelRun = await controller.prompt({
      harnessId: "claude-code",
      workspaceDir: dir1,
      prompt: "WAIT_CANCEL",
      wait: false,
    })
    await new Promise((r) => setTimeout(r, 40))
    const cancelRes = controller.cancel({ runId: cancelRun.runId })
    assert.equal(cancelRes.ok, true)
    let cancelledState = null
    for (let i = 0; i < 40; i += 1) {
      const polled = controller.poll({ runId: cancelRun.runId })
      if (polled.status === "completed") {
        cancelledState = polled
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(cancelledState)
    assert.ok(cancelledState.events.some((e) => e.type === "turn.completed" && e.stopReason === "cancelled"))

    // Trigger `opencode_session_move` via loopback MCP proxy -> next turn rebinds cwd to dir2 with a fresh PID!
    await controller.prompt({
      harnessId: "claude-code",
      workspaceDir: dir1,
      prompt: "TRIGGER_MOVE",
      wait: true,
    })
    const runAfterMove = await controller.prompt({
      harnessId: "claude-code",
      workspaceDir: dir1,
      prompt: "After move",
      wait: true,
    })
    const movedText = runAfterMove.parts.find((p) => p.type === "text")
    assert.ok(movedText && movedText.text.includes(`cwd ${dir2}`), `expected rebound cwd ${dir2}, got: ${movedText?.text}`)
    assert.ok(!movedText.text.includes(`pid ${pid1}`), "expected fresh process PID after cwd rebind")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir1, { recursive: true, force: true })
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

test("plugin default export registers ctx.rpc namespace and disposes cleanly", async () => {
  let registeredDef = null
  let registeredHandlers = null
  let disposed = false
  const fakeCtx = {
    location: { directory: os.tmpdir() },
    rpc: {
      async register(def, handlers) {
        registeredDef = def
        registeredHandlers = handlers
        return {
          async dispose() {
            disposed = true
          },
        }
      },
    },
  }

  assert.equal(plugin.id, "acp-harnesses")
  const cleanup = await plugin.setup(fakeCtx)
  assert.equal(registeredDef.id, "acp-harnesses")
  for (const method of ["status", "harnesses", "models", "config", "setConfig", "prompt", "poll", "cancel", "permission", "stopAll"]) {
    assert.equal(typeof registeredHandlers[method], "function")
  }

  const st = await registeredHandlers.status({})
  assert.equal(st.ok, true)
  assert.equal(st.harnesses.length, 5)

  await cleanup()
  assert.equal(disposed, true)
})

test("AcpLanguageModel emits native reasoning, providerExecuted tool-call/tool-result, text, and finish parts", async () => {
  const dir = makeTempDir("acp-lm-")
  const cfgPath = path.join(dir, "acp-harnesses.json")
  const controller = createAcpHarnessesController({
    configPath: cfgPath,
    defaultWorkspaceDir: dir,
    harnessOptions: {
      "claude-code": {
        commandOverride: { command: process.execPath, args: ["-e", MOCK_ACP_SERVER_SCRIPT] },
      },
    },
  })

  // Verify canonical tool normalization
  assert.deepEqual(
    normalizeAcpToolCall({
      name: "run_command",
      kind: "execute",
      title: "echo hi",
      rawInput: { CommandLine: "echo hi", toolSummary: "Echo hi" },
    }),
    { toolName: "shell", input: { command: "echo hi", description: "Echo hi" } },
  )
  assert.deepEqual(
    normalizeAcpToolCall({
      name: "read_file",
      kind: "read",
      rawInput: { Path: "/tmp/a.ts", StartLine: 10 },
    }),
    { toolName: "read", input: { path: "/tmp/a.ts", offset: 10 } },
  )

  try {
    const model = new AcpLanguageModel({
      harnessId: "claude-code",
      modelId: "claude-opus-4-6",
      controller,
      workspaceDir: dir,
    })
    assert.equal(model.specificationVersion, "v3")
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    })
    const reader = stream.getReader()
    const parts = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      parts.push(value)
    }

    assert.equal(parts[0].type, "stream-start")
    assert.ok(parts.some((p) => p.type === "reasoning-start"))
    assert.ok(parts.some((p) => p.type === "reasoning-delta" && p.delta.toLowerCase().includes("thinking")))
    assert.ok(parts.some((p) => p.type === "reasoning-end"))

    const toolCall = parts.find((p) => p.type === "tool-call")
    assert.ok(toolCall, "expected native tool-call part")
    assert.equal(toolCall.providerExecuted, true)
    assert.equal(toolCall.toolName, "edit")
    assert.doesNotThrow(() => JSON.parse(toolCall.input))

    const toolResult = parts.find((p) => p.type === "tool-result" && p.toolCallId === toolCall.toolCallId)
    assert.ok(toolResult, "expected matching tool-result part")
    assert.equal(toolResult.toolName, toolCall.toolName)
    assert.equal(toolResult.isError, false)

    assert.ok(parts.some((p) => p.type === "text-start"))
    assert.ok(parts.some((p) => p.type === "text-delta" && p.delta.includes("Hello")))
    assert.ok(parts.some((p) => p.type === "text-end"))

    const finish = parts[parts.length - 1]
    assert.equal(finish.type, "finish")
    assert.equal(finish.finishReason.unified, "stop")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("AGY background shells and manage_task/update_steps/invoke_subagent normalize to OpenCode tools and settle cleanly", async () => {
  const taskMap = new Map([["c528e0e0-bb51-4432-8298-04a2d74c3cfb/task-2", "sleep 1000"]])

  assert.deepEqual(
    normalizeAcpToolCall({
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "sleep 1000", WaitMsBeforeAsync: 500, toolSummary: "Sleep in background" },
    }),
    { toolName: "shell", input: { command: "sleep 1000", description: "Sleep in background", background: true } },
  )
  assert.deepEqual(
    normalizeAcpToolCall({
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "npm run dev", IsDaemon: true },
    }),
    { toolName: "shell", input: { command: "npm run dev", description: "npm run dev", background: true } },
  )
  assert.deepEqual(
    normalizeAcpToolCall(
      {
        name: "manage_task",
        kind: "other",
        rawInput: { Action: "kill", TaskId: "c528e0e0-bb51-4432-8298-04a2d74c3cfb/task-2" },
      },
      taskMap,
    ),
    { toolName: "cancel", input: { ids: ["task-2"], description: "Stop sleep 1000" } },
  )
  assert.deepEqual(
    normalizeAcpToolCall(
      {
        name: "manage_task",
        kind: "other",
        rawInput: { Action: "status", TaskId: "c528e0e0-bb51-4432-8298-04a2d74c3cfb/task-2" },
      },
      taskMap,
    ),
    { toolName: "wait", input: { task: "task-2", command: "sleep 1000" } },
  )
  assert.deepEqual(
    normalizeAcpToolCall({
      name: "update_steps",
      rawInput: {
        steps: [
          { title: "Step one", status: "done" },
          { title: "Step two", status: "in_progress" },
        ],
      },
    }),
    {
      toolName: "todowrite",
      input: {
        todos: [
          { id: "1", content: "Step one", status: "completed", priority: "medium" },
          { id: "2", content: "Step two", status: "in_progress", priority: "medium" },
        ],
      },
    },
  )
  assert.deepEqual(
    normalizeAcpToolCall({
      name: "invoke_subagent",
      rawInput: { Role: "Code Researcher", TypeName: "research", Prompt: "Inspect src" },
    }),
    {
      toolName: "subagent",
      input: { description: "Code Researcher", prompt: "Inspect src", subagent_type: "research" },
    },
  )

  // Verify AcpLanguageModel auto-settles a backgrounded `run_command` before the next tool call
  // and ignores a late `failed` update for that same toolCallId without duplicate tool-results.
  const MOCK_BG_ACP_SCRIPT = `
    let buf = "";
    function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "bg_sess_1" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", method: "session/update", params: { update: {
            sessionUpdate: "tool_call", toolCallId: "bg_1", name: "run_command", kind: "execute",
            status: "in_progress", rawInput: { CommandLine: "sleep 1000", WaitMsBeforeAsync: 500 }
          }}});
          send({ jsonrpc: "2.0", method: "session/update", params: { update: {
            sessionUpdate: "tool_call", toolCallId: "kill_1", name: "manage_task", kind: "other",
            status: "in_progress", rawInput: { Action: "kill", TaskId: "sess/task-7" }
          }}});
          send({ jsonrpc: "2.0", method: "session/update", params: { update: {
            sessionUpdate: "tool_call_update", toolCallId: "kill_1", name: "manage_task", status: "completed"
          }}});
          send({ jsonrpc: "2.0", method: "session/update", params: { update: {
            sessionUpdate: "tool_call_update", toolCallId: "bg_1", name: "run_command", status: "failed",
            rawOutput: { output: "Command was terminated", exit_code: -1 }
          }}});
          send({ jsonrpc: "2.0", method: "session/update", params: { update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Stopped sleep 1000." }
          }}});
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
  `
  const dir = makeTempDir("acp-bg-")
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: {
      agy: { commandOverride: { command: process.execPath, args: ["-e", MOCK_BG_ACP_SCRIPT] } },
    },
  })
  try {
    const model = new AcpLanguageModel({
      harnessId: "agy",
      modelId: "gemini-4-neon-low",
      controller,
      workspaceDir: dir,
    })
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "run bg" }] }],
    })
    const reader = stream.getReader()
    const parts = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      parts.push(value)
    }

    const bgCall = parts.find((p) => p.type === "tool-call" && p.toolCallId === "bg_1")
    assert.ok(bgCall)
    assert.equal(bgCall.toolName, "shell")
    assert.equal(JSON.parse(bgCall.input).background, true)

    const bgResults = parts.filter((p) => p.type === "tool-result" && p.toolCallId === "bg_1")
    assert.equal(bgResults.length, 1, "backgrounded shell must settle exactly once")
    assert.equal(bgResults[0].isError, false)
    assert.deepEqual(bgResults[0].result, { type: "text", value: "Running in background." })

    const cancelCall = parts.find((p) => p.type === "tool-call" && p.toolCallId === "kill_1")
    assert.ok(cancelCall)
    assert.equal(cancelCall.toolName, "cancel")
    assert.deepEqual(JSON.parse(cancelCall.input), { ids: ["task-7"], description: "Stop sleep 1000" })

    const cancelResult = parts.find((p) => p.type === "tool-result" && p.toolCallId === "kill_1")
    assert.ok(cancelResult)
    assert.equal(cancelResult.result.value, "Cancelled task-7.")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("buildAcpPromptForConnection replays history on fresh/restarted connection, avoids duplication on same session, and isolates different sessions", () => {
  const conn = new AcpProcessConnection({ harnessId: "agy", workspaceDir: os.tmpdir(), command: "agy" })
  Object.assign(conn, { acpSessionId: "sess_1", currentModelId: "m1", bgTaskCommands: new Map([["t1", "sleep 1000"]]) })
  const history = [
    { role: "system", content: "Huge OpenCode system prompt" },
    { role: "user", content: [{ type: "text", text: "Run sleep 1000 in background" }] },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolName: "shell", input: { command: "sleep 1000", background: true } },
        { type: "text", text: "Started sleep 1000 in background." },
      ],
    },
    { role: "user", content: [{ type: "text", text: "The sleep command" }] },
  ]

  // 1. Fresh connection replays prior turns so restarted ACP harness keeps full context
  const firstPrompt = buildAcpPromptForConnection(history, conn)
  assert.ok(firstPrompt.includes("<conversation_history>"))
  assert.ok(firstPrompt.includes("Run sleep 1000 in background"))
  assert.ok(firstPrompt.includes("sleep 1000"))
  assert.ok(firstPrompt.endsWith("The sleep command"))
  assert.equal(firstPrompt.includes("Huge OpenCode system prompt"), false)

  // 2. Next turn in the SAME conversation sends only the latest user message
  const nextTurn = [
    ...history,
    { role: "assistant", content: [{ type: "text", text: "You mean sleep 1000?" }] },
    { role: "user", content: [{ type: "text", text: "Yes, kill it" }] },
  ]
  const secondPrompt = buildAcpPromptForConnection(nextTurn, conn)
  assert.equal(secondPrompt, "Yes, kill it")
  assert.equal(conn.acpSessionId, "sess_1")

  // 3. Switching to a DIFFERENT OpenCode session resets acpSessionId to prevent context bleed
  const otherSession = [
    { role: "user", content: [{ type: "text", text: "Brand new unrelated chat" }] },
  ]
  const thirdPrompt = buildAcpPromptForConnection(otherSession, conn)
  assert.equal(thirdPrompt, "Brand new unrelated chat")
  assert.equal(conn.acpSessionId, null)
  assert.equal(conn.bgTaskCommands.size, 0)
})

const PERMISSION_OPTIONS = [
  { optionId: "always", kind: "allow_always" },
  { optionId: "once", kind: "allow_once" },
  { optionId: "no", kind: "reject_once" },
]

test("permissionOutcome prefers one-time answers and never turns a refusal into an approval", () => {
  const answer = (options, allowed) => permissionOutcome({ options }, allowed).outcome
  assert.deepEqual(answer(PERMISSION_OPTIONS, true), { outcome: "selected", optionId: "once" })
  assert.deepEqual(answer(PERMISSION_OPTIONS, false), { outcome: "selected", optionId: "no" })
  assert.deepEqual(answer([{ optionId: "always", kind: "allow_always" }], false), { outcome: "cancelled" })
  assert.deepEqual(answer([{ optionId: "no", kind: "reject_once" }], true), { outcome: "cancelled" })
  assert.deepEqual(answer(undefined, true), { outcome: "cancelled" })
})

test("describePermission names commands and files so deny rules match", () => {
  const dir = path.resolve("/work/app")
  const shell = describePermission({ toolCall: { kind: "execute", rawInput: { command: "rm -rf x" } } }, dir)
  assert.equal(shell.action, "shell")
  assert.deepEqual(shell.resources, ["rm -rf x"])
  const edit = describePermission(
    {
      toolCall: {
        kind: "edit",
        rawInput: { path: "/work/app/src/a.ts" },
        locations: [{ path: "/work/app/src/a.ts" }, { path: "/work/secret" }],
      },
    },
    dir,
  )
  assert.equal(edit.action, "edit")
  assert.deepEqual(edit.resources, ["src/a.ts", path.resolve("/work/secret").replaceAll("\\", "/")])
  assert.deepEqual(describePermission({}, dir).resources, ["*"])
})

test("AcpLanguageModel asks the session's user before approving an agent's request", async () => {
  const dir = makeTempDir("acp-ask-")
  const asked = []
  let reply = async () => {}
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    askPermission: async (request) => {
      asked.push(request)
      await reply()
    },
    harnessOptions: {
      "claude-code": {
        commandOverride: { command: process.execPath, args: ["-e", MOCK_ACP_SERVER_SCRIPT] },
      },
    },
  })
  const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "m", controller, workspaceDir: dir })
  const run = async (headers) => {
    const { content } = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "ASK_PERMISSION" }] }],
      headers,
    })
    return content.map((part) => part.text).join("")
  }
  const headers = { "x-opencode-session-id": "ses_test" }
  try {
    assert.match(await run(headers), /allow_once/)
    assert.equal(asked.length, 1)
    assert.equal(asked[0].sessionID, "ses_test")
    assert.equal(asked[0].harnessId, "claude-code")

    reply = async () => {
      throw new Error("declined")
    }
    assert.match(await run(headers), /cancelled/)
    assert.equal(asked.length, 2)

    // A background request of the same session is refused without asking.
    assert.match(await run({ ...headers, "x-opencode-acp-kind": "compaction" }), /cancelled/)
    // Nobody to ask: refused without asking.
    assert.match(await run(undefined), /cancelled/)
    assert.equal(asked.length, 2)
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the plugin prompts even when rules allow, and withdraws the prompt when the turn is interrupted", async () => {
  const dir = makeTempDir("acp-wire-")
  const saved = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  const bin = path.join(dir, "claude-agent-acp")
  fs.writeFileSync(bin, `#!${process.execPath}\n${MOCK_ACP_SERVER_SCRIPT}`, { mode: 0o755 })
  process.env.PATH = dir
  process.env.XDG_CONFIG_HOME = dir

  const pending = []
  const replies = []
  const prompted = Promise.withResolvers()
  let evaluate
  let provideSdk
  const registration = { dispose: async () => {} }
  const cleanup = await plugin.setup({
    location: { directory: dir },
    rpc: { register: async () => registration },
    tool: { list: async () => [] },
    mcp: { list: async () => ({ data: [] }) },
    aisdk: {
      hook: async (_name, callback) => {
        provideSdk = callback
        return registration
      },
    },
    permission: {
      hook: async (_name, callback) => {
        evaluate = callback
        return registration
      },
      list: async () => pending,
      reply: async (input) => {
        replies.push(input)
        pending[0].reject(new Error("declined"))
      },
      assert: (input) =>
        new Promise((_resolve, reject) => {
          pending.push({ ...input, id: "per_1", reject })
          prompted.resolve()
        }),
    },
  })

  try {
    const event = { package: "@opencode/acp-harnesses", model: { providerID: "claude-code" }, options: {} }
    provideSdk(event)
    const interrupt = new AbortController()
    const { stream } = await event.sdk.languageModel("m").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ASK_PERMISSION" }] }],
      headers: { "x-opencode-session-id": "ses_test" },
      abortSignal: interrupt.signal,
    })
    await prompted.promise

    const allowed = { effect: "allow", metadata: pending[0].metadata }
    evaluate(allowed)
    assert.equal(allowed.effect, "ask")
    const denied = { effect: "deny", metadata: pending[0].metadata }
    evaluate(denied)
    assert.equal(denied.effect, "deny")
    const ordinary = { effect: "allow", metadata: { command: "ls" } }
    evaluate(ordinary)
    assert.equal(ordinary.effect, "allow")

    // With the setting on, only what is denied is not allowed, and other chats still ask.
    const file = path.join(process.env.XDG_CONFIG_HOME, "opencode", "acp-harnesses.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const decide = (event) => {
      evaluate(event)
      return event.effect
    }
    const ask = () => ({ effect: "ask", metadata: pending[0].metadata, sessionID: pending[0].sessionID })
    assert.equal(decide(ask()), "ask")
    fs.writeFileSync(file, JSON.stringify({ autoApprove: true }))
    assert.equal(decide(ask()), "allow")
    assert.equal(decide({ ...ask(), effect: "deny" }), "deny")
    assert.equal(decide({ effect: "ask", sessionID: "ses_other", metadata: {} }), "ask")
    fs.writeFileSync(file, JSON.stringify({ autoApprove: "yes" }))
    assert.equal(decide(ask()), "ask")

    interrupt.abort()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(replies.length, 1)
    assert.equal(replies[0].requestID, "per_1")
    assert.equal(replies[0].decision, "reject")
    await stream.cancel()
  } finally {
    await cleanup()
    process.env.PATH = saved.PATH
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function hostContext(tools, assert_ = async () => {}) {
  const asked = []
  return {
    asked,
    ctx: {
      tool: { list: async () => tools },
      mcp: { list: async () => ({ data: [{ name: "my server", status: { status: "connected" } }] }) },
      session: {
        get: async () => ({ id: "ses_1" }),
        context: async () => [
          { type: "assistant", id: "msg_old", agent: "plan" },
          { type: "assistant", id: "msg_new", agent: "build" },
          { type: "user", id: "msg_user" },
        ],
      },
      permission: {
        assert: async (input) => {
          asked.push(input)
          await assert_(input)
        },
      },
    },
  }
}

test("runHostTool runs the registered tool with decoded input and the session's context", async () => {
  const calls = []
  const open = {
    id: "browser_tabs_open",
    name: "open",
    description: "Open a tab",
    input: Schema.Struct({ url: Schema.String }),
    options: { namespace: "browser.tabs", permission: "browser" },
    execute: async (input, context) => {
      calls.push({ input, context })
      return { content: [{ type: "text", text: "opened" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA" }] }
    },
  }
  const { ctx, asked } = hostContext([open])
  assert.equal(hostToolCatalog([open])[0].name, "browser.tabs.open")
  assert.equal(hostToolCatalog([open])[0].inputSchema.properties.url.type, "string")

  const result = await runHostTool(ctx, "browser.tabs.open", { url: "http://localhost" }, { sessionID: "ses_1" })
  assert.deepEqual(result.content, [
    { type: "text", text: "opened" },
    { type: "image", mimeType: "image/png", data: "AAAA" },
  ])
  assert.deepEqual(calls[0].input, { url: "http://localhost" })
  assert.equal(calls[0].context.messageID, "msg_new")
  assert.equal(calls[0].context.agent, "build")
  // The browser tool asks about the exact operation itself.
  assert.equal(asked.length, 0)

  const invalid = await runHostTool(ctx, "browser.tabs.open", {}, { sessionID: "ses_1" })
  assert.equal(invalid.isError, true)
  assert.equal(calls.length, 1)
})

test("runHostTool reports missing tools, missing sessions, refusals and failures as errors", async () => {
  let ran = 0
  const rename = {
    id: "opencode_session_rename",
    name: "rename",
    description: "Rename",
    input: { type: "object" },
    options: { namespace: "opencode.session" },
    execute: async () => {
      ran += 1
      throw new Error("rename failed")
    },
  }
  const turn = { sessionID: "ses_1" }
  const open = hostContext([rename])
  assert.equal((await runHostTool(open.ctx, "generate_image", {}, turn)).isError, true)
  assert.equal((await runHostTool(open.ctx, "opencode_session_rename", {}, {})).isError, true)
  assert.equal(ran, 0)
  const failed = await runHostTool(open.ctx, "opencode_session_rename", {}, turn)
  assert.deepEqual(failed, { isError: true, content: [{ type: "text", text: "rename failed" }] })
  assert.equal(ran, 1)
  const refused = hostContext([rename], async () => {
    throw new Error("declined")
  })
  assert.equal((await runHostTool(refused.ctx, "opencode_session_rename", {}, turn)).isError, true)
  assert.equal(ran, 1)
})

function subagentContext(agents) {
  const ran = []
  const subagent = {
    id: "subagent",
    name: "subagent",
    description: "Spawns an agent",
    input: { type: "object" },
    execute: async (input) => {
      ran.push(input)
      return { content: "started" }
    },
  }
  const models = { ...subagent, id: "opencode_models", name: "models", options: { namespace: "opencode" } }
  const { ctx } = hostContext([subagent, models])
  return { ran, tools: [subagent, models], ctx: { ...ctx, agent: { list: async () => ({ data: agents }) } } }
}

test("agents are offered the models tool, and subagent with the agents it can start", async () => {
  const { ctx } = subagentContext([
    { id: "build", mode: "primary", hidden: false },
    { id: "explore", mode: "subagent", hidden: false, description: "Searches code" },
    { id: "secret", mode: "subagent", hidden: true },
  ])
  const proxy = new LoopbackMcpProxy({ listTools: () => listHostTools(ctx) })
  const listed = await proxy.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["subagent", "opencode_models"])
  assert.match(listed.result.tools[0].description, /- explore: Searches code/)
  assert.doesNotMatch(listed.result.tools[0].description, /- build|- secret/)
})

test("a subagent's inexact model fails with the models it may mean", async () => {
  const { ctx, ran } = subagentContext([])
  const models = [
    { providerID: "openai", id: "gpt-6", name: "GPT-6" },
    { providerID: "zen", id: "gpt-6-mini", name: "GPT-6 mini" },
    { providerID: "zen", id: "kimi", name: "Kimi" },
    { providerID: "claude-code", id: "gpt-6", name: "GPT-6" },
  ]
  const start = (model) =>
    runHostTool({ ...ctx, model: { list: async () => ({ data: models }) } }, "subagent", { agent: "explore", model }, { sessionID: "ses_1" })
  const inexact = await start("GPT 6")
  assert.equal(inexact.isError, true)
  assert.match(inexact.content[0].text, /openai\/gpt-6 [\s\S]*zen\/gpt-6-mini[\s\S]*claude-code\/gpt-6/)
  assert.doesNotMatch(inexact.content[0].text, /kimi/)
  assert.match((await start("nothing")).content[0].text, /No model matches/)
  assert.equal(ran.length, 0)
  for (const model of ["openai/gpt-6", "openai/gpt-6#high", undefined]) assert.notEqual((await start(model)).isError, true)
  assert.equal(ran.length, 3)
})

/** An agent that answers after a moment, with its process, the prompts it has had, and what it was asked. */
const CHATTY_AGENT = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let sessions = 0;
const turns = {};
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's' + ++sessions } });
  if (m.method !== 'session/prompt') return m.id !== undefined && send({ id: m.id, result: {} });
  const sessionId = m.params.sessionId;
  const turn = (turns[sessionId] = (turns[sessionId] ?? 0) + 1);
  const text = '[' + turn + ':' + m.params.prompt[0].text + ']';
  setTimeout(() => {
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id: m.id, result: { stopReason: 'end_turn' } });
  }, 80);
});`

test("chats in one folder keep their own conversation, at the same time and with the same first message", async () => {
  const dir = makeTempDir("acp-chats-")
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", CHATTY_AGENT] } } },
  })
  const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
  const ask = async (session, prompt, kind = "primary") => {
    const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "opus", controller, workspaceDir: dir })
    const headers = { "x-opencode-session-id": session, "x-opencode-acp-kind": kind }
    return (await model.doGenerate({ prompt, headers })).content[0].text
  }
  try {
    assert.deepEqual(await Promise.all([ask("ses_a", [user("one")]), ask("ses_b", [user("two")])]), ["[1:one]", "[1:two]"])
    // Same first message as the first chat, yet a chat of its own.
    assert.equal(await ask("ses_c", [user("one")]), "[1:one]")
    const reply = { role: "assistant", content: [{ type: "text", text: "[1:one]" }] }
    // Other requests about a chat start anew each time and leave it alone, but a compaction needs what it holds.
    assert.equal(await ask("ses_a", [user("aside")], "generate"), "[1:aside]")
    assert.equal(await ask("ses_a", [user("aside")], "generate"), "[1:aside]")
    const history = [user("one"), reply, user("more")]
    assert.equal(await ask("ses_a", history), "[2:more]")
    assert.equal(await ask("ses_a", [...history, reply, user("Summarize")], "compaction"), "[3:Summarize]")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a chat that moves itself is told to stop, and goes on in the new directory", async () => {
  const notes = []
  const move = {
    id: "opencode_session_move",
    name: "move",
    description: "Move",
    input: { type: "object" },
    options: { namespace: "opencode.session" },
    execute: async (input) => ({ output: { sessionID: input.sessionID ?? "ses_1", directory: input.directory }, content: "Moved." }),
  }
  const { ctx } = hostContext([move])
  const session = {
    ...ctx.session,
    get: async () => ({ id: "ses_1", location: { directory: "/old" } }),
    synthetic: async (input) => notes.push(input),
  }
  const run = async (args) => (await runHostTool({ ...ctx, session }, "opencode_session_move", args, { sessionID: "ses_1" })).content[0].text
  assert.equal(await run({ directory: "/new", sessionID: "ses_2" }), "Moved.")
  assert.equal(await run({ directory: "/old" }), "Moved.")
  assert.equal(notes.length, 0)
  assert.match(await run({ directory: "/new" }), /End it now/)
  assert.deepEqual(notes.map((note) => [note.sessionID, note.delivery]), [["ses_1", "steer"]])
  assert.match(notes[0].text, /\/new/)
})

test("a reply ends once its chat has moved, after the tools that still run", async () => {
  const dir = makeTempDir("acp-move-")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const update = (u) => send({ method: 'session/update', params: { sessionId: 's', update: u } });
const text = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
let mcp, prompt;
rl.on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/cancel') { text('interrupted'); return send({ id: prompt, result: { stopReason: 'cancelled' } }); }
  if (m.method === 'initialize') return send({ id: m.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
  if (m.method === 'session/new') { mcp = m.params.mcpServers[0]; return send({ id: m.id, result: { sessionId: 's' } }); }
  if (m.method !== 'session/prompt') return m.id !== undefined && send({ id: m.id, result: {} });
  prompt = m.id;
  for (const toolCallId of ['move', 'other']) update({ sessionUpdate: 'tool_call', toolCallId, title: toolCallId, rawInput: { a: 1 } });
  await fetch(mcp.url, { method: 'POST', headers: Object.fromEntries(mcp.headers.map((h) => [h.name, h.value])), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'opencode_session_move', arguments: { directory: '/new' } } }) });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'move', status: 'completed' });
  text('waiting');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'other', status: 'completed' });
  text('kept working');
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    invokeTool: async () => ({ content: [{ type: "text", text: "moves" }] }),
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "opus", controller, workspaceDir: dir })
    const headers = { "x-opencode-session-id": "ses_1" }
    const result = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }], headers })
    assert.deepEqual(result.content.filter((part) => part.type === "text").map((part) => part.text), ["waiting"])
    assert.equal(result.finishReason.unified, "stop")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a deleted chat takes its processes and the agent's copies with it, also once the process is gone", async () => {
  const dir = makeTempDir("acp-forget-")
  const log = path.join(dir, "log")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/delete') require('fs').appendFileSync(${JSON.stringify(log)}, m.params.sessionId + ' ');
  if (m.method === 'initialize') return send({ id: m.id, result: { agentCapabilities: { sessionCapabilities: { delete: {} } } } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'agent-' + process.pid } });
  if (m.id !== undefined) send({ id: m.id, result: {} });
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const harness = controller.harnesses.get("claude-code")
    const started = []
    harness.onChatSession = (chatID, id) => started.push([chatID, id])
    const mine = await harness.acquireProcess(dir, process.env, "ses_1")
    const aside = await harness.acquireProcess(dir, process.env, "ses_1::generate")
    const other = await harness.acquireProcess(dir, process.env, "ses_10")
    for (const conn of [mine, aside, other]) await conn.ensureSession([])
    assert.deepEqual(started.map(([chatID]) => chatID), ["ses_1", "ses_1", "ses_10"])
    const ids = started.filter(([chatID]) => chatID === "ses_1").map(([, id]) => id)
    await harness.forgetChat("ses_1", ids)
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split(" "), ids)
    assert.deepEqual([mine.closed, aside.closed, other.closed], [true, true, false])
    assert.equal(harness.servesChat("ses_1"), false)
    await harness.forgetChat("ses_1", ["left-over"])
    assert.match(fs.readFileSync(log, "utf8"), /left-over/)
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("titleFromRequest names a first message without running the agent", () => {
  const request = (text) => `Here is the first message of the conversation:\n\n<message>\n${text}\n</message>\n\nReply with only the title.`
  assert.equal(titleFromRequest(request("\n  Fix   the login bug\nmore detail")), "Fix the login bug")
  assert.equal(titleFromRequest(request("x".repeat(200))).length, 60)
  assert.equal(titleFromRequest("Here is the conversation so far"), undefined)
})

test("modelConfigOption reads flat and grouped model choices", () => {
  const flat = modelConfigOption([
    { id: "mode", category: "mode", options: [{ value: "plan", name: "Plan" }] },
    { id: "model", category: "model", currentValue: "opus", options: [{ value: "opus", name: "Opus" }] },
  ])
  assert.deepEqual(flat, { id: "model", current: "opus", models: [{ modelId: "opus", name: "Opus" }] })
  const grouped = modelConfigOption([
    { id: "m", category: "model", options: [{ group: "a", options: [{ value: "x", name: "X" }] }, { group: "b", options: [{ value: "y", name: "Y" }] }] },
  ])
  assert.deepEqual(grouped.models.map((model) => model.modelId), ["x", "y"])
  assert.equal(modelConfigOption(undefined), undefined)
})

test("an agent's own model list wins over its config option", async () => {
  const dir = makeTempDir("acp-both-")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  const result = m.method === 'session/new' ? { sessionId: 's', models: { currentModelId: 'a', availableModels: [{ modelId: 'a', name: 'A' }, { modelId: 'b', name: 'B' }] }, configOptions: [{ id: 'model', category: 'model', options: [{ value: 'a', name: 'A' }] }] } : {};
  if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { agy: { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const harness = controller.harnesses.get("agy")
    const connection = await harness.acquireProcess(dir)
    await connection.ensureSession([])
    assert.deepEqual(harness.models.map((model) => model.id), ["a", "b"])
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("models from config options are listed, and choosing one sets that option", async () => {
  const dir = makeTempDir("acp-config-")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let model = 'opus';
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's', configOptions: [{ id: 'model', category: 'model', currentValue: model, options: [{ value: 'opus', name: 'Opus' }, { value: 'haiku', name: 'Haiku' }] }] } });
  if (m.method === 'session/set_config_option') { model = m.params.configId + '=' + m.params.value; return send({ id: m.id, result: {} }); }
  if (m.method === 'session/prompt') send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: model } } } });
  if (m.id !== undefined) send({ id: m.id, result: { stopReason: 'end_turn' } });
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "haiku", controller, workspaceDir: dir })
    const { content } = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
    assert.equal(content[0].text, "model=haiku")
    assert.deepEqual(controller.harnesses.get("claude-code").models.map((item) => item.id), ["opus", "haiku"])
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("tools of installed MCP servers are offered only by opt-in, and run without a second permission check", async () => {
  const search = {
    id: "my_server_search",
    name: "search",
    description: "Search",
    input: { type: "object", properties: { q: { type: "string" } } },
    options: { namespace: "my_server" },
    execute: async (input) => ({ output: { found: input.q } }),
  }
  const other = { ...search, id: "other_search", options: { namespace: "other" } }
  const catalog = hostToolCatalog([search, other])
  assert.deepEqual(new LoopbackMcpProxy({ toolCatalog: catalog }).listExposedTools(), [])
  const proxy = new LoopbackMcpProxy({ toolCatalog: catalog, optInTools: ["my_server_*"] })
  assert.deepEqual(proxy.listExposedTools().map((tool) => tool.name), ["my_server_search"])
  assert.equal(proxy.allows("other_search"), false)
  const { ctx, asked } = hostContext([search, other])
  const result = await runHostTool(ctx, "my_server_search", { q: "x" }, { sessionID: "ses_1" })
  assert.equal(result.content[0].text, JSON.stringify({ found: "x" }))
  assert.equal(asked.length, 0)
})

test("a tool announced without input is shown once its command is known, and parallel tools keep their output", async () => {
  const dir = makeTempDir("acp-stream-")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const up = (update) => send({ method: 'session/update', params: { update } });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/prompt') {
    up({ sessionUpdate: 'tool_call', toolCallId: 'a', name: 'Bash', kind: 'execute', title: 'Terminal', rawInput: {} });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'ls -la', rawInput: { command: 'ls -la' } });
    up({ sessionUpdate: 'tool_call', toolCallId: 'b', name: 'Read', kind: 'read', title: 'Read File', rawInput: {} });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 'b', rawInput: { file_path: '/x/a.txt' } });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', rawOutput: 'text' });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', rawOutput: 'total 4' });
  }
  if (m.id !== undefined) send({ id: m.id, result: { sessionId: 's', stopReason: 'end_turn' } });
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "m", controller, workspaceDir: dir })
    const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
    const parts = await Array.fromAsync(stream)
    const calls = parts.filter((part) => part.type === "tool-call")
    assert.equal(JSON.parse(calls.find((part) => part.toolCallId === "a").input).command, "ls -la")
    assert.equal(JSON.parse(calls.find((part) => part.toolCallId === "b").input).path, "/x/a.txt")
    assert.equal(calls.length, 2)
    assert.match(parts.find((part) => part.type === "tool-result" && part.toolCallId === "a").result.value, /^total 4$/)
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("agent slash commands are named after the agent, and go first in the prompt", () => {
  const commands = agentCommands([
    { name: "compact", description: "Free up  context", input: { hint: "[notes]" } },
    { name: "model", description: "Pick" },
    { name: "bad name" },
  ])
  assert.deepEqual(commands, [{ name: "compact", description: "Free up context [notes]" }])
  assert.equal(commandName("claude-code", "compact"), "claude:compact")
  assert.equal(commandName("agy", "plan"), "agy:plan")

  const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
  const conn = {}
  assert.equal(buildAcpPromptForConnection([user("one"), user("/usage")], conn), "/usage")
  assert.match(buildAcpPromptForConnection([user("one"), user("/usage"), user("two")], conn), /one[\s\S]*two/)
})

test("suggestedPrompt takes the first suggestion with text", () => {
  assert.equal(suggestedPrompt([{ prompt: [{ type: "text", text: " " }] }, { prompt: [{ type: "text", text: "Run the tests" }] }]), "Run the tests")
  assert.equal(suggestedPrompt([]), undefined)
})

test("tool results are plain text, and Claude's background commands are marked as such", async () => {
  assert.equal(normalizeAcpToolCall({ name: "Bash", kind: "execute", rawInput: { command: "sleep 9", run_in_background: true } }).input.background, true)
  const dir = makeTempDir("acp-text-")
  const script = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const tool = (toolCallId, name, kind, status, rawOutput) => {
  send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId, name, kind, rawInput: { command: 'x' } } } });
  send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput } } });
};
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/prompt') {
    tool('hi', 'Bash', 'execute', 'completed', 'hi');
    tool('code', 'run_command', 'execute', 'completed', { output: '', exit_code: 2 });
    tool('mcp', 'mcp__x__y', 'other', 'completed', [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]);
    tool('fail', 'Bash', 'execute', 'failed', 'Exit code 1\\nhi');
  }
  if (m.id !== undefined) send({ id: m.id, result: { sessionId: 's', stopReason: 'end_turn' } });
});`
  const controller = createAcpHarnessesController({
    configPath: path.join(dir, "acp-harnesses.json"),
    defaultWorkspaceDir: dir,
    harnessOptions: { "claude-code": { commandOverride: { command: process.execPath, args: ["-e", script] } } },
  })
  try {
    const model = new AcpLanguageModel({ harnessId: "claude-code", modelId: "m", controller, workspaceDir: dir })
    const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }] })
    const results = Object.fromEntries(
      (await Array.fromAsync(stream)).filter((part) => part.type === "tool-result").map((part) => [part.toolCallId, part.result]),
    )
    assert.deepEqual(results.hi, { type: "text", value: "hi" })
    assert.equal(results.code.value, "Command exited with code 2.")
    assert.equal(results.mcp.value, "one\ntwo")
    assert.equal(results.fail, "Exit code 1\nhi")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const USAGE_NOW = Date.parse("2026-12-24T09:00:00Z")

test("Claude Code usage: its limits only, with reset times in the time zone it names", () => {
  const result = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    "Current session: 9% used · 7m of 5h · resets 3pm (Africa/Casablanca)",
    "Current week (all models): 100% used · day 2 of 7 · resets Jan 2, 9:30pm (America/New_York)",
    "",
    "What's contributing to your usage?",
    "  25%  Run fewer sessions at once · up to 4 at once",
  ].join("\n")
  const report = parseClaudeUsage(JSON.stringify({ result, is_error: false }), USAGE_NOW)
  assert.deepEqual(report.windows, [
    { label: "Current session", percent: 9, limited: false, resetsAtMs: Date.parse("2026-12-24T14:00:00Z") },
    { label: "Current week (all models)", percent: 100, limited: true, resetsAtMs: Date.parse("2027-01-03T02:30:00Z") },
  ])
  assert.throws(() => parseClaudeUsage(JSON.stringify({ result: "Total cost: $0.00" }), USAGE_NOW), /subscription login/)
})

test("usage text: tables and headed lists, used or left, and never a guess", () => {
  const reset = "2026-12-29T18:00:00Z"
  const table = `Context window: 12% used\n| Model group | Limit | Remaining | Resets |\n|---|---|---|---|\n| Gemini Models | Weekly Limit | 86% | ${reset} |`
  assert.deepEqual(parseUsageText(table, USAGE_NOW), [
    { label: "Gemini Models · Weekly Limit", percent: 14, limited: false, resetsAtMs: Date.parse(reset) },
  ])
  const list = "**Claude and GPT models**\n- Five Hour Limit: 0% remaining (resets in 1h 30m)\n- Weekly Limit: 40%"
  assert.deepEqual(parseUsageText(list, USAGE_NOW), [
    { label: "Claude and GPT models · Five Hour Limit", percent: 100, limited: true, resetsAtMs: USAGE_NOW + 90 * 60_000 },
  ])
  assert.equal(parseReset("no reset here", USAGE_NOW), null)
  const antigravity =
    "### Session\n- Context: 0 / 1048576 tokens (0%)\n- Total tokens: 0\n\n### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 0% (resets 2026-12-24 14:13 +00)\n  - Five Hour Limit Remaining: disabled\n- **Claude and GPT models**\n  - Five Hour Limit Remaining: 100%"
  assert.deepEqual(parseUsageText(antigravity, USAGE_NOW), [
    { label: "Gemini Models · Weekly Limit", percent: 100, limited: true, resetsAtMs: Date.parse("2026-12-24T14:13:00Z") },
    { label: "Claude and GPT models · Five Hour Limit", percent: 0, limited: false, resetsAtMs: null },
  ])
})

test("Kiro and Junie usage", () => {
  const kiro = parseKiroUsage("\u001b[1mEstimated Usage | resets on 01/01 | KIRO PRO+\u001b[0m\nCredits (12.50 of 50 covered in plan)\n████ 25%\n", USAGE_NOW)
  assert.equal(kiro.plan, "KIRO PRO+")
  assert.deepEqual(kiro.credits, { used: 12.5, limit: 50, remaining: 37.5, unit: "credits" })
  assert.equal(kiro.windows[0].percent, 25)
  assert.equal(new Date(kiro.windows[0].resetsAtMs).getFullYear(), 2027)
  assert.equal(parseJunieUsage("## Stats\n**Remaining balance:** 1,234.5 credits", USAGE_NOW).credits.remaining, 1234.5)
  assert.throws(() => parseJunieUsage("Tokens: 12", USAGE_NOW), /JetBrains AI login/)
})

test("agents are asked for usage only on refresh, and only through a command they announce", async () => {
  const dir = makeTempDir()
  const log = path.join(dir, "log")
  const agent = (announce) => `
    const fs = require("fs")
    fs.appendFileSync(${JSON.stringify(log)}, "start\\n")
    const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
    require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line)
      if (msg.method === "session/new") {
        send({ id: msg.id, result: { sessionId: "s" } })
        const announce = (names) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "available_commands_update", availableCommands: names.map((name) => ({ name })) } } })
        announce(["plan"])
        setTimeout(() => announce(["plan", ${JSON.stringify(announce)}]), 1200)
        return
      }
      if (msg.method === "session/prompt") {
        fs.appendFileSync(${JSON.stringify(log)}, msg.params.prompt[0].text + "\\n")
        send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Weekly limit: 70% left" } } } })
      }
      send({ id: msg.id, result: {} })
    })`
  const controller = (announce) =>
    createAcpHarnessesController({
      configPath: path.join(dir, "config.json"),
      defaultWorkspaceDir: dir,
      usageCache: new Map(),
      harnesses: [new AgyHarness({ commandOverride: { command: process.execPath, args: ["-e", agent(announce)] } })],
    })
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [])

  const good = controller("usage")
  assert.deepEqual(await good.usage(), { agents: [] })
  assert.deepEqual(lines(), [])
  const [reading] = (await good.usage({ refresh: true })).agents
  assert.equal(reading.status.kind, "ready")
  assert.equal(reading.windows[0].percent, 30)
  await good.usage({ refresh: true })
  assert.deepEqual((await good.usage()).agents, [reading])
  assert.deepEqual(lines(), ["start", "/usage"])

  const [old] = (await controller("other").usage({ refresh: true })).agents
  assert.equal(old.status.kind, "unsupported")
  assert.deepEqual(lines(), ["start", "/usage", "start"])
})

test("an agent without a login says which one it is and how to log in", async () => {
  // Refuses whatever `REFUSE` names, as agents do.
  const script = `
    require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line)
      const reply = (rest) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...rest }) + "\\n")
      if (msg.method === process.env.REFUSE) return reply({ error: { code: -32000, message: "Authentication required" } })
      if (msg.method === "initialize") return reply({ result: { protocolVersion: 1, agentCapabilities: {} } })
      if (msg.method === "session/new") return reply({ result: { sessionId: "s" } })
      reply({ result: { stopReason: "end_turn" } })
    })`
  const dir = makeTempDir()
  const options = { commandOverride: { command: process.execPath, args: ["-e", script] } }
  const controller = createAcpHarnessesController({ configPath: path.join(dir, "config.json"), harnessOptions: { cursor: options } })
  const ask = async (refuse) => {
    process.env.REFUSE = refuse
    const model = new AcpLanguageModel({ harnessId: "cursor", modelId: "auto", controller, workspaceDir: makeTempDir() })
    const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
    return Array.fromAsync(stream)
  }
  const cursor = controller.harnesses.get("cursor")
  try {
    for (const method of ["session/new", "session/prompt"]) {
      const error = (await ask(method)).find((part) => part.type === "error")?.error
      assert.ok(error instanceof LoginRequired)
      assert.match(error.message, /^Cursor CLI needs you to log in\. Run "agent login"/)
      assert.equal(controller.listHarnesses().find((it) => it.id === "cursor").login, "agent login")
    }
    await assert.rejects(ask("initialize"), LoginRequired)
    // Once it answers, it has a login.
    await ask("nothing")
    assert.equal(controller.listHarnesses().find((it) => it.id === "cursor").login, undefined)
  } finally {
    delete process.env.REFUSE
    await controller.stopAll?.()
  }
  // The same code means other things too, and a chat may be about logging in.
  const other = Object.assign(new Error("Rate limited"), { code: -32000 })
  assert.equal(explainFailure(cursor, other), other)
  const refused = Object.assign(new Error("login required"), { code: -32602 })
  assert.equal(explainFailure(cursor, refused), refused)
})

test("normalizeAcpToolCall recognizes all Antigravity/ACP background shell flags and wait thresholds", () => {
  const bgInputs = [
    { CommandLine: "pnpm dev", IsDaemon: true },
    { CommandLine: "pnpm dev", isDaemon: true },
    { CommandLine: "pnpm dev", is_daemon: true },
    { CommandLine: "pnpm dev", Blocking: false },
    { CommandLine: "pnpm dev", blocking: false },
    { CommandLine: "sleep 10", WaitMsBeforeAsync: 500 },
    { CommandLine: "sleep 10", WaitMsBeforeAsync: "500" },
    { CommandLine: "sleep 10", waitMsBeforeAsync: 500 },
    { CommandLine: "sleep 10", wait_ms_before_async: 1000 },
  ]
  for (const rawInput of bgInputs) {
    const normalized = normalizeAcpToolCall({ name: "run_command", kind: "execute", rawInput })
    assert.equal(normalized.toolName, "shell", JSON.stringify(rawInput))
    assert.equal(normalized.input.background, true, JSON.stringify(rawInput))
  }

  const fgInputs = [
    { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 },
    { CommandLine: "echo hi", WaitMsBeforeAsync: "5000" },
    { CommandLine: "echo hi", WaitMsBeforeAsync: "" },
    { CommandLine: "echo hi", WaitMsBeforeAsync: "   " },
    { CommandLine: "echo hi", Blocking: true },
    { CommandLine: "echo hi", IsDaemon: false },
  ]
  for (const rawInput of fgInputs) {
    const normalized = normalizeAcpToolCall({ name: "run_command", kind: "execute", rawInput })
    assert.equal(normalized.toolName, "shell", JSON.stringify(rawInput))
    assert.equal("background" in normalized.input, false, JSON.stringify(rawInput))
  }
})

test("BaseAcpHarness.normalizeUpdate normalizes Antigravity run_command background shell", () => {
  const harness = new AgyHarness()
  const ops = harness.normalizeUpdate({
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "agy_bg_1",
      name: "run_command",
      title: "Start dev server",
      kind: "execute",
      rawInput: { CommandLine: "pnpm dev", IsDaemon: true },
    },
  })
  assert.deepEqual(ops, [
    {
      op: "tool_start",
      externalId: "agy_bg_1",
      name: "shell",
      title: "Start dev server",
      kind: "execute",
      input: { command: "pnpm dev", description: "Start dev server", background: true },
    },
  ])
})

test("AcpLanguageModel keeps parallel foreground shells open, settles dynamically backgrounded shells, tracks task IDs, and holds empty in_progress calls", async () => {
  async function runScript(script) {
    const dir = makeTempDir("acp-bg-cases-")
    const controller = createAcpHarnessesController({
      configPath: path.join(dir, "acp-harnesses.json"),
      defaultWorkspaceDir: dir,
      harnessOptions: {
        agy: { commandOverride: { command: process.execPath, args: ["-e", script] } },
      },
    })
    try {
      const model = new AcpLanguageModel({
        harnessId: "agy",
        modelId: "gemini-4-neon-low",
        controller,
        workspaceDir: dir,
      })
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "run" }] }],
      })
      return await Array.fromAsync(stream)
    } finally {
      await controller.stopAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const wrap = (body) => `
    let buf = "";
    function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "bg_cases" } });
        } else if (msg.method === "session/prompt") {
          ${body}
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
  `

  // 1. Parallel foreground run_command + sibling read_file: shell must NOT be settled as background.
  const parallelParts = await runScript(wrap(`
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "fg_1", name: "run_command", kind: "execute",
      status: "in_progress", rawInput: { CommandLine: "echo hello", WaitMsBeforeAsync: 5000 }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "rd_1", name: "read_file", kind: "read",
      status: "in_progress", rawInput: { Path: "/tmp/a.txt" }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "rd_1", status: "completed", rawOutput: "file contents"
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "fg_1", status: "completed", rawOutput: { output: "hello\\n", exit_code: 0 }
    }}});
  `))
  const fgResults = parallelParts.filter((p) => p.type === "tool-result" && p.toolCallId === "fg_1")
  assert.equal(fgResults.length, 1)
  assert.deepEqual(fgResults[0].result, { type: "text", value: "hello" })

  // 2. Dynamically backgrounded run_command (WaitMsBeforeAsync: 5000) settles on usage_update and on agent_message_chunk.
  for (const trigger of [
    `send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", usage: { inputTokens: 10, outputTokens: 5 } }}});`,
    `send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still running." } }}});`,
  ]) {
    const dynParts = await runScript(wrap(`
      send({ jsonrpc: "2.0", method: "session/update", params: { update: {
        sessionUpdate: "tool_call", toolCallId: "dyn_1", name: "run_command", kind: "execute",
        status: "in_progress", rawInput: { CommandLine: "sleep 30", WaitMsBeforeAsync: 5000 }
      }}});
      ${trigger}
      send({ jsonrpc: "2.0", method: "session/update", params: { update: {
        sessionUpdate: "tool_call_update", toolCallId: "dyn_1", status: "failed",
        rawOutput: { output: "terminated", exit_code: -1 }
      }}});
    `))
    const dynResults = dynParts.filter((p) => p.type === "tool-result" && p.toolCallId === "dyn_1")
    assert.equal(dynResults.length, 1, trigger)
    assert.equal(dynResults[0].isError, false)
    assert.deepEqual(dynResults[0].result, { type: "text", value: "Running in background." })
  }

  // 3. settleTool extracts task ID from completed run_command string output so later manage_task resolves original command.
  const taskIdParts = await runScript(wrap(`
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "bg_srv", name: "run_command", kind: "execute",
      status: "in_progress", rawInput: { CommandLine: "pnpm dev", WaitMsBeforeAsync: 5000 }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "bg_srv", status: "completed",
      rawOutput: { output: "Started background task with task id: conv/task-42\\n" }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "fg_other", name: "run_command", kind: "execute",
      status: "in_progress", rawInput: { CommandLine: "echo unrelated", WaitMsBeforeAsync: 5000 }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "fg_other", status: "completed",
      rawOutput: { output: "unrelated\\n", exit_code: 0 }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "kill_42", name: "manage_task", kind: "other",
      status: "in_progress", rawInput: { Action: "kill", TaskId: "conv/task-42" }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "kill_42", status: "completed"
    }}});
  `))
  const killCall = taskIdParts.find((p) => p.type === "tool-call" && p.toolCallId === "kill_42")
  assert.ok(killCall)
  assert.equal(killCall.toolName, "cancel")
  assert.deepEqual(JSON.parse(killCall.input), { ids: ["task-42"], description: "Stop pnpm dev" })

  // 4. Empty in_progress tool_call held until tool_call_update supplies rawInput with IsDaemon: true.
  const delayedParts = await runScript(wrap(`
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "late_bg", name: "run_command", kind: "execute",
      status: "in_progress", rawInput: {}
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call_update", toolCallId: "late_bg",
      rawInput: { CommandLine: "pnpm dev", IsDaemon: true }
    }}});
    send({ jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." }
    }}});
  `))
  const lateCall = delayedParts.find((p) => p.type === "tool-call" && p.toolCallId === "late_bg")
  assert.ok(lateCall)
  assert.equal(lateCall.toolName, "shell")
  assert.equal(JSON.parse(lateCall.input).command, "pnpm dev")
  assert.equal(JSON.parse(lateCall.input).background, true)
  const lateResult = delayedParts.filter((p) => p.type === "tool-result" && p.toolCallId === "late_bg")
  assert.equal(lateResult.length, 1)
  assert.deepEqual(lateResult[0].result, { type: "text", value: "Running in background." })
})
