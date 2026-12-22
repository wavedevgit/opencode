import { execFile } from "node:child_process"
import type { Plugin } from "@opencode/plugin"

type SetModule = (x: number, y: number, dark: boolean) => void
type CommandResult = { stdout: string; stderr: string; exitCode: number; notFound: boolean }
type TailscaleStatus = {
  available: boolean
  installed: boolean
  running: boolean
  backendState: string
  serving: boolean
  error?: string
  dnsName?: string
  magicDnsUrl?: string
  tailnetName?: unknown
  serveTarget?: unknown
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined
}

const COMMAND_TIMEOUT_MS = 5000

const ECC_PER_BLOCK = [
  7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30,
  30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
]
const BLOCKS = [
  1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19,
  20, 21, 22, 24, 25,
]
const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

function multiply(x: number, y: number) {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function bch(data: number, degree: number, generator: number) {
  let rem = data
  for (let i = 0; i < degree; i++) rem = (rem << 1) ^ ((rem >>> (degree - 1)) * generator)
  return (data << degree) | rem
}

function rawModules(version: number) {
  const base = (16 * version + 128) * version + 64
  if (version < 2) return base
  const count = Math.floor(version / 7) + 2
  return base - ((25 * count - 10) * count - 55) - (version >= 7 ? 36 : 0)
}

function dataCapacity(version: number) {
  return Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version - 1] * BLOCKS[version - 1]
}

function alignmentPositions(version: number, size: number) {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  return [6, ...Array.from({ length: count - 1 }, (_, i) => size - 7 - (count - 2 - i) * step)]
}

function drawFormat(mask: number, size: number, set: SetModule) {
  const bits = bch((1 << 3) | mask, 10, 0x537) ^ 0x5412
  const bit = (i: number) => ((bits >>> i) & 1) === 1
  for (let i = 0; i <= 5; i++) set(8, i, bit(i))
  set(8, 7, bit(6))
  set(8, 8, bit(7))
  set(7, 8, bit(8))
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
  set(8, size - 8, true)
}

function drawFunctionPatterns(version: number, size: number, set: SetModule) {
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, dist !== 2 && dist !== 4)
      }
    }
  }
  const positions = alignmentPositions(version, size)
  const last = positions.length - 1
  positions.forEach((cx, i) =>
    positions.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }),
  )
  drawFormat(0, size, set)
  if (version < 7) return
  const bits = bch(version, 12, 0x1f25)
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    const dark = ((bits >>> i) & 1) === 1
    set(a, b, dark)
    set(b, a, dark)
  }
}

function dataCodewords(bytes: Uint8Array, version: number) {
  const capacity = dataCapacity(version)
  const bits: number[] = []
  const append = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  append(0b0100, 4)
  append(bytes.length, version < 10 ? 8 : 16)
  bytes.forEach((byte) => append(byte, 8))
  append(0, Math.min(4, capacity * 8 - bits.length))
  append(0, (8 - (bits.length % 8)) % 8)
  const data = Array.from({ length: bits.length / 8 }, (_, i) =>
    bits.slice(i * 8, i * 8 + 8).reduce((byte, bit) => (byte << 1) | bit, 0),
  )
  return [...data, ...Array.from({ length: capacity - data.length }, (_, i) => (i % 2 === 0 ? 0xec : 0x11))]
}

function reedSolomonDivisor(degree: number) {
  const result = Array<number>(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = multiply(root, 2)
  }
  return result
}

function reedSolomonRemainder(data: number[], divisor: number[]) {
  return data.reduce(
    (rem, byte) => {
      const factor = byte ^ rem[0]
      return [...rem.slice(1), 0].map((v, i) => v ^ multiply(divisor[i], factor))
    },
    divisor.map(() => 0),
  )
}

function addErrorCorrection(data: number[], version: number) {
  const blocks = BLOCKS[version - 1]
  const ecc = ECC_PER_BLOCK[version - 1]
  const raw = Math.floor(rawModules(version) / 8)
  const short = blocks - (raw % blocks)
  const shortLen = Math.floor(raw / blocks) - ecc
  const divisor = reedSolomonDivisor(ecc)
  const split = Array.from({ length: blocks }, (_, i) => {
    const start = i * shortLen + Math.max(0, i - short)
    return data.slice(start, start + shortLen + (i < short ? 0 : 1))
  })
  const interleave = (rows: number[][], length: number) =>
    Array.from({ length }, (_, i) => rows.flatMap((row) => (i < row.length ? [row[i]] : []))).flat()
  return [
    ...interleave(split, shortLen + 1),
    ...interleave(
      split.map((block) => reedSolomonRemainder(block, divisor)),
      ecc,
    ),
  ]
}

function linePenalty(line: boolean[]) {
  const size = line.length
  const history = [0, 0, 0, 0, 0, 0, 0]
  const push = (length: number) => {
    history.pop()
    history.unshift(history[0] === 0 ? length + size : length)
  }
  const finders = () => {
    const n = history[1]
    const core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n
    return (
      (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
      (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0)
    )
  }
  let result = 0
  let color = false
  let run = 0
  for (const dark of line) {
    if (dark === color) {
      run++
      if (run === 5) result += 3
      if (run > 5) result++
      continue
    }
    push(run)
    if (!color) result += finders() * 40
    color = dark
    run = 1
  }
  if (color) {
    push(run)
    run = 0
  }
  push(run + size)
  return result + finders() * 40
}

function penalty(modules: boolean[][]) {
  const size = modules.length
  const cols = modules.map((_, x) => modules.map((row) => row[x]))
  const lines = [...modules, ...cols].reduce((sum, line) => sum + linePenalty(line), 0)
  const boxes = modules
    .slice(1)
    .flatMap((row, y) =>
      row.slice(1).filter((dark, x) => dark === row[x] && dark === modules[y][x] && dark === modules[y][x + 1]),
    ).length
  const dark = modules.flat().filter(Boolean).length
  const total = size * size
  return lines + boxes * 3 + (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10
}

function encodeQr(text: string) {
  const bytes = new TextEncoder().encode(text)
  const version = Array.from({ length: 40 }, (_, i) => i + 1).find(
    (v) => 4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= dataCapacity(v) * 8,
  )
  if (version === undefined) return undefined
  const size = version * 4 + 17
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  drawFunctionPatterns(version, size, (x, y, dark) => {
    modules[y][x] = dark
    reserved[y][x] = true
  })
  const codewords = addErrorCorrection(dataCodewords(bytes, version), version)
  let bitIdx = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const y = ((right + 1) & 2) === 0 ? size - 1 - vertical : vertical
        if (reserved[y][x] || bitIdx >= codewords.length * 8) continue
        modules[y][x] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
        bitIdx++
      }
    }
  }
  const candidates = MASKS.map((mask, index) => {
    const masked = modules.map((row, y) => row.map((dark, x) => dark !== (!reserved[y][x] && mask(x, y))))
    drawFormat(index, size, (x, y, dark) => {
      masked[y][x] = dark
    })
    return masked
  })
  const scores = candidates.map(penalty)
  const best = candidates[scores.indexOf(Math.min(...scores))]
  return {
    size: best.length,
    rows: best.map((row) => row.map((dark) => (dark ? "1" : "0")).join("")),
  }
}

function runTailscale(args: string[]) {
  return new Promise<CommandResult>((resolve) => {
    execFile("tailscale", args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ stdout, stderr, exitCode: 0, notFound: false })
        return
      }
      resolve({
        stdout: stdout || "",
        stderr: stderr || error.message || "",
        exitCode: typeof error.code === "number" ? error.code : 1,
        notFound: error.code === "ENOENT",
      })
    })
  })
}

function matchesPort(proxy: unknown, port?: number) {
  const normalized = String(proxy || "")
    .trim()
    .replace(/\/+$/, "")
  if (typeof port === "number" && port > 0) {
    return (
      normalized === `http://127.0.0.1:${port}` ||
      normalized === `http://localhost:${port}` ||
      normalized === `http://[::1]:${port}`
    )
  }
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(normalized)
}

function parseServeStatus(stdout: string, port?: number): { serving: boolean; target?: unknown } {
  const trimmed = String(stdout || "").trim()
  if (!trimmed || trimmed === "{}") return { serving: false }
  try {
    const data: unknown = JSON.parse(trimmed)
    const web = object(data)?.Web
    if (!web || typeof web !== "object") return { serving: false }
    for (const [hostPort, entry] of Object.entries(web)) {
      const handlers = object(object(entry)?.Handlers)
      if (!hostPort.endsWith(":443") || !handlers) continue
      for (const handler of Object.values(handlers)) {
        const proxy = object(handler)?.Proxy
        if (handler && typeof handler === "object" && matchesPort(proxy, port)) {
          return { serving: true, target: proxy }
        }
      }
    }
  } catch {}
  return { serving: false }
}

function attachPairing(status: TailscaleStatus, pairingCode: unknown) {
  if (!status.serving || !status.magicDnsUrl) return status
  const url =
    typeof pairingCode === "string" && pairingCode.trim().length > 0
      ? new URL(`/auth/connect/${encodeURIComponent(pairingCode.trim())}`, status.magicDnsUrl).href
      : status.magicDnsUrl
  const qr = encodeQr(url)
  if (!qr) return status
  return { ...status, pairing: { url, qr } }
}

async function detectStatus(port?: number): Promise<TailscaleStatus> {
  const res = await runTailscale(["status", "--json"])
  if (res.notFound) {
    return {
      available: false,
      installed: false,
      running: false,
      backendState: "NotInstalled",
      serving: false,
    }
  }
  if (res.exitCode !== 0 && !res.stdout.trim()) {
    return {
      available: false,
      installed: true,
      running: false,
      backendState: "Stopped",
      serving: false,
      error: res.stderr.trim() || "Tailscale daemon is not running",
    }
  }
  let data: Record<string, unknown> | undefined
  try {
    data = object(JSON.parse(res.stdout))
  } catch {
    return {
      available: false,
      installed: true,
      running: false,
      backendState: "Error",
      serving: false,
      error: "Failed to parse tailscale status output",
    }
  }
  const backendState = typeof data?.BackendState === "string" ? data.BackendState : "Unknown"
  const running = backendState === "Running"
  const self = object(data?.Self)
  const rawDns = typeof self?.DNSName === "string" ? self.DNSName.trim().replace(/\.+$/, "") : ""
  const dnsName = rawDns.length > 0 ? rawDns : undefined
  const magicDnsUrl = dnsName ? `https://${dnsName}` : undefined
  const tailnet = object(data?.CurrentTailnet)
  const tailnetName = tailnet?.Name || tailnet?.MagicDNSSuffix || data?.MagicDNSSuffix || undefined
  const base = {
    available: true,
    installed: true,
    running,
    backendState,
    ...(dnsName ? { dnsName, magicDnsUrl } : {}),
    ...(tailnetName ? { tailnetName } : {}),
  }
  if (!running) return { ...base, serving: false }
  const serveRes = await runTailscale(["serve", "status", "--json"])
  const serve = serveRes.exitCode === 0 ? parseServeStatus(serveRes.stdout, port) : { serving: false }
  return {
    ...base,
    serving: serve.serving,
    ...(serve.target ? { serveTarget: serve.target } : {}),
  }
}

const RPC_DEF = {
  id: "tailscale",
  methods: {
    status: {
      input: { type: "object" },
      output: { type: "object" },
    },
    expose: {
      input: { type: "object" },
      output: { type: "object" },
    },
  },
  events: {},
} as const

export default {
  id: "tailscale",
  async setup(ctx) {
    let lastPort: number | undefined
    void detectStatus().catch(() => {})

    const registration = await ctx.rpc.register(RPC_DEF, {
      async status(value) {
        const input = object(value);
        const port = typeof input?.port === "number" && input.port > 0 ? input.port : lastPort
        if (typeof port === "number") lastPort = port
        const status = await detectStatus(port)
        return attachPairing(status, input?.pairingCode)
      },
      async expose(value) {
        const input = object(value);
        const enabled = Boolean(input?.enabled)
        const port = typeof input?.port === "number" && input.port > 0 ? input.port : lastPort
        if (typeof port === "number") lastPort = port
        if (enabled) {
          if (typeof port !== "number" || port <= 0) {
            throw new Error("Could not determine local server port for Tailscale Serve")
          }
          const target = `http://127.0.0.1:${port}`
          const res = await runTailscale(["serve", "--bg", "--https=443", target])
          if (res.notFound) throw new Error("Tailscale is not installed on this machine")
          if (res.exitCode !== 0) {
            throw new Error(res.stderr.trim() || res.stdout.trim() || "Failed to enable Tailscale Serve")
          }
          const refreshed = await detectStatus(port)
          const next = refreshed.serving ? refreshed : { ...refreshed, serving: true, serveTarget: target }
          return attachPairing(next, input?.pairingCode)
        }
        const res = await runTailscale(["serve", "--https=443", "off"])
        if (res.notFound) throw new Error("Tailscale is not installed on this machine")
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim() || res.stdout.trim() || "Failed to disable Tailscale Serve")
        }
        const refreshed = await detectStatus(port)
        return refreshed.serving ? { ...refreshed, serving: false, serveTarget: undefined } : refreshed
      },
    })

    return () => registration.dispose()
  },
} satisfies Plugin.Plugin
