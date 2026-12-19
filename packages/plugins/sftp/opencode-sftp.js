// OpenCode SFTP File Transfer server plugin
// Zero external dependencies; browses, downloads, and uploads files over SFTP or the connected OpenCode server.

import { execFile } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true }
const MAX_TRANSFER_BYTES = 50 * 1024 * 1024
const SFTP_TIMEOUT_MS = 30_000

export function defaultProfilesPath() {
  if (process.env.OPENCODE_SFTP_PROFILES) return process.env.OPENCODE_SFTP_PROFILES
  return path.join(os.homedir(), ".opencode", "sftp-profiles.json")
}

export function defaultSshConfigPath() {
  if (process.env.OPENCODE_SSH_CONFIG) return process.env.OPENCODE_SSH_CONFIG
  return path.join(os.homedir(), ".ssh", "config")
}

function expandTilde(rawPath) {
  if (typeof rawPath !== "string") return ""
  const trimmed = rawPath.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function normalizePosixPath(rawPath) {
  const input = typeof rawPath === "string" ? rawPath.trim() : ""
  if (!input || input === ".") return "."
  if (input === "/") return "/"
  const parts = input.split("/")
  const isAbs = input.startsWith("/")
  const stack = []
  for (const part of parts) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop()
      } else if (!isAbs) {
        stack.push("..")
      }
      continue
    }
    stack.push(part)
  }
  if (isAbs) return `/${stack.join("/")}`
  return stack.length > 0 ? stack.join("/") : "."
}

function joinPosixPath(basePath, name) {
  const base = normalizePosixPath(basePath)
  if (base === ".") return name
  if (base === "/") return `/${name}`
  return `${base.replace(/\/+$/, "")}/${name}`
}

function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    const lowerA = a.name.toLowerCase()
    const lowerB = b.name.toLowerCase()
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
}

export function quoteSftpArg(value) {
  const str = String(value ?? "")
  if (/[\r\n\0]/.test(str)) {
    throw new Error("Path contains unsupported control characters.")
  }
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

export function parseSftpLsOutput(output, basePath = ".") {
  const entries = []
  const lines = String(output ?? "").split(/\r?\n/)
  const lineRe = /^([dlcbps-][rwxstST-]{9}[+@.]?)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2}\s+\d+\s+[\d:]+)\s+(.+)$/

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line || line.startsWith("sftp>") || line.startsWith("total ")) continue
    const match = lineRe.exec(line)
    if (!match) continue
    const permissions = match[1]
    const size = Number.parseInt(match[2], 10)
    const modified = match[3].replace(/\s+/g, " ").trim()
    let rawName = match[4]
    const isSymlink = permissions.startsWith("l")
    if (isSymlink) {
      const arrowIdx = rawName.indexOf(" -> ")
      if (arrowIdx !== -1) rawName = rawName.slice(0, arrowIdx)
    }
    const name = rawName.trim()
    if (!name || name === "." || name === "..") continue
    const isDir = permissions.startsWith("d")
    entries.push({
      name,
      path: joinPosixPath(basePath, name),
      isDir,
      size: Number.isFinite(size) ? size : 0,
      modified,
      permissions,
    })
  }

  return sortEntries(entries)
}

export function parseSshConfig(content) {
  const hosts = []
  const lines = String(content ?? "").split(/\r?\n/)
  let current = null

  function flushCurrent() {
    if (!current || current.aliases.length === 0) return
    for (const alias of current.aliases) {
      hosts.push({
        id: `ssh:${alias}`,
        name: alias,
        sshAlias: alias,
        host: current.hostName || alias,
        port: current.port,
        user: current.user,
        identityFile: current.identityFile,
        source: "ssh_config",
      })
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim().replace(/^"(.*)"$/, "$1")

    if (key === "host") {
      flushCurrent()
      const aliases = value
        .split(/\s+/)
        .map((part) => part.trim())
        .filter((part) => part && !/[*?![\]]/.test(part))
      current = {
        aliases,
        hostName: undefined,
        port: undefined,
        user: undefined,
        identityFile: undefined,
      }
      continue
    }

    if (!current) continue
    if (key === "hostname" && !current.hostName) current.hostName = value
    if (key === "user" && !current.user) current.user = value
    if (key === "identityfile" && !current.identityFile) current.identityFile = value
    if (key === "port" && current.port === undefined) {
      const parsed = Number.parseInt(value, 10)
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        current.port = parsed
      }
    }
  }

  flushCurrent()
  return hosts
}

function readSavedProfiles(profilesPath) {
  try {
    const raw = fs.readFileSync(profilesPath, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.profiles)) return []
    return parsed.profiles
      .filter((item) => item && typeof item === "object" && typeof item.id === "string" && typeof item.host === "string")
      .map((item) => ({
        id: item.id,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.host,
        host: item.host.trim(),
        port: typeof item.port === "number" && Number.isInteger(item.port) ? item.port : undefined,
        user: typeof item.user === "string" && item.user.trim() ? item.user.trim() : undefined,
        identityFile:
          typeof item.identityFile === "string" && item.identityFile.trim() ? item.identityFile.trim() : undefined,
        defaultPath:
          typeof item.defaultPath === "string" && item.defaultPath.trim() ? item.defaultPath.trim() : undefined,
        source: "saved",
      }))
  } catch {
    return []
  }
}

function writeSavedProfiles(profilesPath, profiles) {
  const dir = path.dirname(profilesPath)
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({ version: 1, profiles }, null, 2)
  const tmpPath = `${profilesPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, payload, "utf8")
  fs.renameSync(tmpPath, profilesPath)
}

function readSshConfigProfiles(sshConfigPath) {
  try {
    const raw = fs.readFileSync(sshConfigPath, "utf8")
    return parseSshConfig(raw)
  } catch {
    return []
  }
}

function parsePort(value) {
  if (value === undefined || value === null || value === "") return undefined
  const num = typeof value === "number" ? value : Number.parseInt(String(value).trim(), 10)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error("Port must be a number between 1 and 65535.")
  }
  return num
}

function validateHost(rawHost) {
  const host = typeof rawHost === "string" ? rawHost.trim() : ""
  if (!host) throw new Error("SSH host is required.")
  if (/[\s\r\n\0]/.test(host) || host.startsWith("-")) {
    throw new Error("SSH host contains unsupported characters.")
  }
  return host
}

function validateUser(rawUser) {
  if (rawUser === undefined || rawUser === null) return undefined
  const user = String(rawUser).trim()
  if (!user) return undefined
  if (/[\s\r\n\0@]/.test(user) || user.startsWith("-")) {
    throw new Error("SSH username contains unsupported characters.")
  }
  return user
}

function validateFileName(rawName) {
  const name = typeof rawName === "string" ? rawName.trim() : ""
  if (!name || name === "." || name === ".." || /[/\\\r\n\0]/.test(name)) {
    throw new Error("File name is invalid.")
  }
  return name
}

function formatSftpError(err, stderr) {
  if (err && err.code === "ENOENT") {
    return "The sftp command is not installed on this server."
  }
  const detail = String(stderr || err?.message || "").trim()
  const lower = detail.toLowerCase()
  if (lower.includes("permission denied")) {
    return "Authentication failed. Check your SSH username or identity key."
  }
  if (lower.includes("connection refused")) {
    return "Could not connect to the SSH host (connection refused)."
  }
  if (lower.includes("timed out") || lower.includes("etimedout")) {
    return "Connection to the SSH host timed out."
  }
  if (lower.includes("could not resolve hostname")) {
    return "Could not find that SSH host. Check the hostname."
  }
  if (lower.includes("no such file") || lower.includes("not found")) {
    return "That remote file or folder does not exist."
  }
  if (detail) {
    const firstLine = detail.split(/\r?\n/).find((line) => line.trim() && !line.startsWith("sftp>"))
    if (firstLine) return firstLine.trim()
  }
  return "SFTP command failed."
}

function execFileAsync(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(formatSftpError(err, stderr)))
        return
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") })
    })
  })
}

async function runSftpBatch(target, commands) {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-"))
  const batchPath = path.join(tempDir, "batch.sftp")
  try {
    await fs.promises.writeFile(batchPath, `${commands.join("\n")}\n`, "utf8")
    const args = [
      "-b",
      batchPath,
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=10",
    ]
    if (target.port) {
      args.push("-P", String(target.port))
    }
    if (target.identityFile) {
      args.push("-i", expandTilde(target.identityFile))
    }
    const destination =
      target.sshAlias && !target.userOverride
        ? target.sshAlias
        : target.user
          ? `${target.user}@${target.host}`
          : target.host
    args.push(destination)
    return await execFileAsync("sftp", args, SFTP_TIMEOUT_MS)
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function createSftpController(options = {}) {
  const profilesPath = options.profilesPath ?? defaultProfilesPath()
  const sshConfigPath = options.sshConfigPath ?? defaultSshConfigPath()
  const defaultServerDir = options.defaultServerDir ?? os.homedir()
  const runBatch = options.runSftpBatch ?? runSftpBatch

  function listAllProfiles() {
    const saved = readSavedProfiles(profilesPath)
    const sshConfig = readSshConfigProfiles(sshConfigPath)
    return {
      ok: true,
      profiles: [...saved, ...sshConfig],
      saved,
      sshConfig,
    }
  }

  function saveProfile(input) {
    const host = validateHost(input?.host)
    const port = parsePort(input?.port)
    const user = validateUser(input?.user)
    const identityFile =
      typeof input?.identityFile === "string" && input.identityFile.trim() ? input.identityFile.trim() : undefined
    const defaultPath =
      typeof input?.defaultPath === "string" && input.defaultPath.trim() ? input.defaultPath.trim() : undefined
    const name =
      typeof input?.name === "string" && input.name.trim()
        ? input.name.trim()
        : user
          ? `${user}@${host}`
          : host

    const saved = readSavedProfiles(profilesPath)
    const requestedId = typeof input?.id === "string" && input.id.trim() ? input.id.trim() : null
    const id = requestedId && !requestedId.startsWith("ssh:") ? requestedId : `profile-${crypto.randomUUID().slice(0, 8)}`
    const profile = { id, name, host, port, user, identityFile, defaultPath, source: "saved" }
    const existingIdx = saved.findIndex((item) => item.id === id)
    if (existingIdx >= 0) {
      saved[existingIdx] = profile
    } else {
      saved.push(profile)
    }
    writeSavedProfiles(profilesPath, saved)
    return { ok: true, profile, profiles: [...saved, ...readSshConfigProfiles(sshConfigPath)] }
  }

  function deleteProfile(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : ""
    if (!id) throw new Error("Profile id is required.")
    const saved = readSavedProfiles(profilesPath)
    const next = saved.filter((item) => item.id !== id)
    const deleted = next.length !== saved.length
    if (deleted) {
      writeSavedProfiles(profilesPath, next)
    }
    return { ok: true, deleted, profiles: [...next, ...readSshConfigProfiles(sshConfigPath)] }
  }

  function resolveMode(input) {
    if (input?.mode === "server") return "server"
    if (input?.mode === "ssh") return "ssh"
    if (input?.profileId || input?.host) return "ssh"
    return "server"
  }

  function resolveSshTarget(input) {
    const profileId = typeof input?.profileId === "string" ? input.profileId.trim() : ""
    let profile = null
    if (profileId) {
      const all = listAllProfiles().profiles
      profile = all.find((item) => item.id === profileId)
      if (!profile) {
        throw new Error("Selected SSH profile was not found.")
      }
    }
    const host = validateHost(input?.host ?? profile?.host)
    const userOverride = typeof input?.user === "string" && input.user.trim().length > 0
    const user = validateUser(userOverride ? input.user : profile?.user)
    const port = parsePort(input?.port ?? profile?.port)
    const identityFile =
      typeof input?.identityFile === "string" && input.identityFile.trim()
        ? input.identityFile.trim()
        : profile?.identityFile
    return {
      host,
      port,
      user,
      userOverride,
      identityFile,
      sshAlias: profile?.sshAlias,
    }
  }

  function resolveServerPath(rawPath) {
    const expanded = expandTilde(rawPath)
    if (!expanded || expanded === ".") return path.resolve(defaultServerDir)
    return path.resolve(expanded)
  }

  async function list(input = {}) {
    const mode = resolveMode(input)
    if (mode === "server") {
      const targetDir = resolveServerPath(input?.path)
      const dirEntries = await fs.promises.readdir(targetDir, { withFileTypes: true })
      const entries = []
      for (const dirent of dirEntries) {
        const fullPath = path.join(targetDir, dirent.name)
        let isDir = dirent.isDirectory()
        let size = 0
        let modified = ""
        let permissions = isDir ? "drwxr-xr-x" : "-rw-r--r--"
        try {
          const stat = await fs.promises.stat(fullPath)
          isDir = stat.isDirectory()
          size = stat.size
          modified = stat.mtime.toISOString()
          permissions = `${isDir ? "d" : "-"}${(stat.mode & 0o777).toString(8).padStart(3, "0")}`
        } catch {
          // Keep basic entry info if stat fails (e.g. broken symlink or restricted file).
        }
        entries.push({
          name: dirent.name,
          path: fullPath,
          isDir,
          size,
          modified,
          permissions,
        })
      }
      return {
        ok: true,
        mode: "server",
        path: targetDir,
        entries: sortEntries(entries),
      }
    }

    const target = resolveSshTarget(input)
    const remotePath = normalizePosixPath(input?.path || ".")
    const command = remotePath === "." ? "ls -la" : `ls -la ${quoteSftpArg(remotePath)}`
    const { stdout } = await runBatch(target, ["pwd", command])
    let resolvedPath = remotePath
    const pwdMatch = /Remote working directory:\s*(.+)/.exec(stdout)
    if (remotePath === "." && pwdMatch?.[1]) {
      resolvedPath = normalizePosixPath(pwdMatch[1].trim())
    }
    const entries = parseSftpLsOutput(stdout, resolvedPath)
    return {
      ok: true,
      mode: "ssh",
      path: resolvedPath,
      entries,
    }
  }

  async function download(input = {}) {
    const mode = resolveMode(input)
    const remotePath = typeof input?.remotePath === "string" ? input.remotePath.trim() : ""
    if (!remotePath) throw new Error("Remote file path is required.")

    if (mode === "server") {
      const targetPath = resolveServerPath(remotePath)
      const stat = await fs.promises.stat(targetPath)
      if (!stat.isFile()) {
        throw new Error("Only files can be downloaded.")
      }
      if (stat.size > MAX_TRANSFER_BYTES) {
        throw new Error("File is too large to download (limit is 50 MB).")
      }
      const buf = await fs.promises.readFile(targetPath)
      return {
        ok: true,
        name: path.basename(targetPath),
        path: targetPath,
        size: buf.length,
        contentBase64: buf.toString("base64"),
      }
    }

    const target = resolveSshTarget(input)
    const normalizedRemote = normalizePosixPath(remotePath)
    const fileName = path.posix.basename(normalizedRemote)
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-dl-"))
    const localTempPath = path.join(tempDir, "download.bin")
    try {
      await runBatch(target, [`get ${quoteSftpArg(normalizedRemote)} ${quoteSftpArg(localTempPath)}`])
      const stat = await fs.promises.stat(localTempPath)
      if (stat.size > MAX_TRANSFER_BYTES) {
        throw new Error("File is too large to download (limit is 50 MB).")
      }
      const buf = await fs.promises.readFile(localTempPath)
      return {
        ok: true,
        name: fileName,
        path: normalizedRemote,
        size: buf.length,
        contentBase64: buf.toString("base64"),
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function upload(input = {}) {
    const mode = resolveMode(input)
    const fileName = validateFileName(input?.fileName)
    const contentBase64 = typeof input?.contentBase64 === "string" ? input.contentBase64 : null
    if (contentBase64 === null) {
      throw new Error("File content is required.")
    }
    const buf = Buffer.from(contentBase64, "base64")
    if (buf.length > MAX_TRANSFER_BYTES) {
      throw new Error("File is too large to upload (limit is 50 MB).")
    }

    if (mode === "server") {
      const targetDir = resolveServerPath(input?.remoteDir)
      const destPath = path.join(targetDir, fileName)
      await fs.promises.mkdir(targetDir, { recursive: true })
      await fs.promises.writeFile(destPath, buf)
      return {
        ok: true,
        remotePath: destPath,
        size: buf.length,
      }
    }

    const target = resolveSshTarget(input)
    const remoteDir = normalizePosixPath(input?.remoteDir || ".")
    const remotePath = joinPosixPath(remoteDir, fileName)
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-ul-"))
    const localTempPath = path.join(tempDir, "upload.bin")
    try {
      await fs.promises.writeFile(localTempPath, buf)
      await runBatch(target, [`put ${quoteSftpArg(localTempPath)} ${quoteSftpArg(remotePath)}`])
      return {
        ok: true,
        remotePath,
        size: buf.length,
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function mkdir(input = {}) {
    const mode = resolveMode(input)
    const remotePath = typeof input?.remotePath === "string" ? input.remotePath.trim() : ""
    if (!remotePath) throw new Error("Folder path is required.")

    if (mode === "server") {
      const targetPath = resolveServerPath(remotePath)
      await fs.promises.mkdir(targetPath, { recursive: true })
      return { ok: true, remotePath: targetPath }
    }

    const target = resolveSshTarget(input)
    const normalizedRemote = normalizePosixPath(remotePath)
    await runBatch(target, [`mkdir ${quoteSftpArg(normalizedRemote)}`])
    return { ok: true, remotePath: normalizedRemote }
  }

  async function profiles(input = {}) {
    const action = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "list"
    if (action === "save") return saveProfile(input)
    if (action === "delete") return deleteProfile(input)
    return listAllProfiles()
  }

  return { list, download, upload, mkdir, profiles }
}

export default {
  id: "opencode-sftp",
  async setup(ctx) {
    const controller = createSftpController({
      defaultServerDir: ctx.location?.directory || os.homedir(),
    })

    const rpc = await ctx.rpc.register(
      {
        id: "sftp",
        methods: {
          list: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          download: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          upload: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          mkdir: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          profiles: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
        },
        events: {},
      },
      {
        list: async (input) => controller.list(input),
        download: async (input) => controller.download(input),
        upload: async (input) => controller.upload(input),
        mkdir: async (input) => controller.mkdir(input),
        profiles: async (input) => controller.profiles(input),
      },
    )

    return async () => {
      await rpc.dispose()
    }
  },
}
