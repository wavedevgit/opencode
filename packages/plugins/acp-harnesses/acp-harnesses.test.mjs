import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import plugin, {
  AcpLanguageModel,
  AgyHarness,
  buildAcpPromptForConnection,
  ClaudeCodeHarness,
  CursorHarness,
  DENY_CORE,
  JunieHarness,
  KiroHarness,
  LoopbackMcpProxy,
  MAX_STDOUT_RING_BYTES,
  PROXY_SERVER_PREFIX,
  RealtimeSessionTransformer,
  RingBuffer32K,
  createAcpHarnessesController,
  createDefaultHarnesses,
  isToolAllowed,
  normalizeAcpToolCall,
  reduceSessionOps,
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

test("LoopbackMcpProxy: Bearer auth, DENY_CORE blocking, allowlist, browser.* normalization, recursive subagent block", async () => {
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

    // 4. Recursive subagent call to external harness model is blocked
    const recResp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "subagent", arguments: { model: "claude-code/claude-opus-4-6", prompt: "hi" } },
      }),
    })
    const recJson = await recResp.json()
    assert.equal(recJson.result.isError, true)

    // 5. Non-external subagent call is allowed
    const okSubResp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "subagent", arguments: { model: "anthropic/claude-sonnet-4-6", prompt: "hi" } },
      }),
    })
    const okSubJson = await okSubResp.json()
    assert.notEqual(okSubJson.result.isError, true)

    // 6. opencode_session_move triggers onSessionMove callback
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

    // 7. browserMode: "all" exposes extended browser tools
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
    assert.equal(bgResults[0].result.background, true)

    const cancelCall = parts.find((p) => p.type === "tool-call" && p.toolCallId === "kill_1")
    assert.ok(cancelCall)
    assert.equal(cancelCall.toolName, "cancel")
    assert.deepEqual(JSON.parse(cancelCall.input), { ids: ["task-7"], description: "Stop sleep 1000" })

    const cancelResult = parts.find((p) => p.type === "tool-result" && p.toolCallId === "kill_1")
    assert.ok(cancelResult)
    assert.equal(cancelResult.result, "Cancelled task-7.")
  } finally {
    await controller.stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("buildAcpPromptForConnection replays history on fresh/restarted connection, avoids duplication on same session, and isolates different sessions", () => {
  const conn = { acpSessionId: "sess_1", currentModelId: "m1", bgTaskCommands: new Map([["t1", "sleep 1000"]]) }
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
