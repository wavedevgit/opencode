import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"

type SftpInput = Record<string, unknown>
type DirectoryEntry = {
  name: string
  path: string
  isDir: boolean
  size: number
  modified: string
  permissions: string
}

const MAX_TRANSFER_BYTES = 50 * 1024 * 1024
const MAX_FOLDER_FILES = 1000
const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const

export function expandTilde(rawPath: unknown) {
  if (typeof rawPath !== "string") return ""
  const trimmed = rawPath.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2))
  return trimmed
}

function validateFileName(fileName: unknown) {
  const name = typeof fileName === "string" ? fileName.trim() : ""
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new Error("Invalid file name.")
  }
  return name
}

function sortEntries(entries: DirectoryEntry[]) {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  })
}

export function createSftpController(options: { defaultServerDir?: string } = {}) {
  const defaultServerDir = options.defaultServerDir || os.homedir()

  function resolveServerPath(rawPath: unknown) {
    const expanded = expandTilde(rawPath)
    if (!expanded || expanded === ".") return path.resolve(defaultServerDir)
    return path.resolve(expanded)
  }

  async function list(input: SftpInput = {}) {
    const targetDir = resolveServerPath(input?.path)
    const dirEntries = await fs.promises.readdir(targetDir, { withFileTypes: true })
    const entries: DirectoryEntry[] = []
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
      path: targetDir,
      entries: sortEntries(entries),
    }
  }

  async function download(input: SftpInput = {}) {
    const remotePath = typeof input?.remotePath === "string" ? input.remotePath.trim() : ""
    if (!remotePath) throw new Error("Remote file path is required.")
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

  async function downloadFolder(input: SftpInput = {}) {
    const remotePath = typeof input?.remotePath === "string" ? input.remotePath.trim() : ""
    if (!remotePath) throw new Error("Remote folder path is required.")
    const targetPath = resolveServerPath(remotePath)
    const stat = await fs.promises.stat(targetPath)
    if (!stat.isDirectory()) {
      throw new Error("Selected path is not a folder.")
    }

    const files: { relPath: string; isDir: boolean; contentBase64: string }[] = []
    let totalBytes = 0
    let fileCount = 0

    async function walk(dir: string, relPrefix: string): Promise<void> {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const fullPath = path.join(dir, entry.name)
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          files.push({ relPath, isDir: true, contentBase64: "" })
          await walk(fullPath, relPath)
          continue
        }
        if (!entry.isFile()) continue
        fileCount += 1
        if (fileCount > MAX_FOLDER_FILES) {
          throw new Error(`Folder has too many files to download (limit is ${MAX_FOLDER_FILES} files).`)
        }
        const entryStat = await fs.promises.stat(fullPath)
        totalBytes += entryStat.size
        if (totalBytes > MAX_TRANSFER_BYTES) {
          throw new Error("Folder is too large to download (limit is 50 MB).")
        }
        const buf = await fs.promises.readFile(fullPath)
        files.push({ relPath, isDir: false, contentBase64: buf.toString("base64") })
      }
    }

    await walk(targetPath, "")
    return {
      ok: true,
      name: path.basename(targetPath) || "folder",
      path: targetPath,
      totalBytes,
      fileCount,
      files,
    }
  }

  async function upload(input: SftpInput = {}) {
    const fileName = validateFileName(input?.fileName)
    const contentBase64 = typeof input?.contentBase64 === "string" ? input.contentBase64 : null
    if (contentBase64 === null) {
      throw new Error("File content is required.")
    }
    const buf = Buffer.from(contentBase64, "base64")
    if (buf.length > MAX_TRANSFER_BYTES) {
      throw new Error("File is too large to upload (limit is 50 MB).")
    }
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

  async function mkdir(input: SftpInput = {}) {
    const remotePath = typeof input?.remotePath === "string" ? input.remotePath.trim() : ""
    if (!remotePath) throw new Error("Folder path is required.")
    const targetPath = resolveServerPath(remotePath)
    await fs.promises.mkdir(targetPath, { recursive: true })
    return { ok: true, remotePath: targetPath }
  }

  async function rename(input: SftpInput = {}) {
    const rawOld = typeof input?.oldPath === "string" ? input.oldPath.trim() : ""
    const rawNew = typeof input?.newPath === "string" ? input.newPath.trim() : ""
    if (!rawOld || rawOld.includes("\0")) throw new Error("Original path is required.")
    if (!rawNew || rawNew.includes("\0")) throw new Error("New path is required.")
    const oldPath = resolveServerPath(rawOld)
    const newPath = resolveServerPath(rawNew)
    if (oldPath === newPath) {
      return { ok: true, oldPath, newPath }
    }
    await fs.promises.lstat(oldPath)
    let destExists = false
    try {
      await fs.promises.lstat(newPath)
      destExists = true
    } catch (err) {
      if (err && (typeof err !== "object" || !("code" in err) || err.code !== "ENOENT")) throw err
    }
    if (destExists) {
      throw new Error("A file or folder with that name already exists.")
    }
    await fs.promises.rename(oldPath, newPath)
    return { ok: true, oldPath, newPath }
  }

  return { list, download, downloadFolder, upload, mkdir, rename }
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
          downloadFolder: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          upload: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          mkdir: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
          rename: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA },
        },
        events: {},
      },
      {
        list: async (input) => controller.list(input as SftpInput),
        download: async (input) => controller.download(input as SftpInput),
        downloadFolder: async (input) => controller.downloadFolder(input as SftpInput),
        upload: async (input) => controller.upload(input as SftpInput),
        mkdir: async (input) => controller.mkdir(input as SftpInput),
        rename: async (input) => controller.rename(input as SftpInput),
      },
    )

    return async () => {
      await rpc.dispose()
    }
  },
} satisfies Plugin.Plugin
