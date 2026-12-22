import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import plugin, { createSftpController } from "./opencode-sftp.ts"

test("server mode supports list, mkdir, upload, download, and downloadFolder round-trip", async () => {
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-test-"))
  try {
    const ctrl = createSftpController({ defaultServerDir: tempRoot })
    const subDir = path.join(tempRoot, "uploads")
    const mk = await ctrl.mkdir({ remotePath: subDir })
    assert.equal(mk.ok, true)

    const payload = Buffer.from("hello from opencode sftp!\n", "utf8")
    const up = await ctrl.upload({
      remoteDir: subDir,
      fileName: "greeting.txt",
      contentBase64: payload.toString("base64"),
    })
    assert.equal(up.ok, true)
    assert.equal(up.size, payload.length)

    const listed = await ctrl.list({ path: tempRoot })
    assert.equal(listed.ok, true)
    assert.equal(listed.entries.length, 1)
    assert.equal(listed.entries[0].name, "uploads")
    assert.equal(listed.entries[0].isDir, true)

    const dl = await ctrl.download({ remotePath: up.remotePath })
    assert.equal(dl.ok, true)
    assert.equal(dl.name, "greeting.txt")
    assert.equal(Buffer.from(dl.contentBase64, "base64").toString("utf8"), "hello from opencode sftp!\n")

    const dlDir = await ctrl.downloadFolder({ remotePath: subDir })
    assert.equal(dlDir.ok, true)
    assert.equal(dlDir.name, "uploads")
    assert.equal(dlDir.fileCount, 1)
    assert.equal(dlDir.files.length, 1)
    assert.equal(dlDir.files[0].relPath, "greeting.txt")
    assert.equal(Buffer.from(dlDir.files[0].contentBase64, "base64").toString("utf8"), "hello from opencode sftp!\n")

    const renamedFile = path.join(subDir, "welcome.txt")
    const rnFile = await ctrl.rename({ oldPath: up.remotePath, newPath: renamedFile })
    assert.equal(rnFile.ok, true)
    assert.equal(rnFile.newPath, renamedFile)

    const existingDir = path.join(tempRoot, "other")
    await ctrl.mkdir({ remotePath: existingDir })
    await assert.rejects(
      () => ctrl.rename({ oldPath: subDir, newPath: existingDir }),
      /already exists/i,
    )

    const renamedDir = path.join(tempRoot, "archive")
    const rnDir = await ctrl.rename({ oldPath: subDir, newPath: renamedDir })
    assert.equal(rnDir.ok, true)
    assert.equal(rnDir.newPath, renamedDir)
    const afterRename = await ctrl.list({ path: renamedDir })
    assert.equal(afterRename.entries.length, 1)
    assert.equal(afterRename.entries[0].name, "welcome.txt")
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true })
  }
})

test("plugin setup registers only RPC id 'sftp' and zero AI tools", async () => {
  let registeredRpc = null
  let toolRegistered = false
  let disposed = false

  const ctx = {
    location: { directory: os.tmpdir() },
    rpc: {
      register: async (def, handlers) => {
        registeredRpc = { def, handlers }
        return {
          dispose: async () => {
            disposed = true
          },
        }
      },
    },
    tool: {
      transform: async () => {
        toolRegistered = true
      },
    },
  }

  const cleanup = await plugin.setup(ctx)
  assert.equal(plugin.id, "opencode-sftp")
  assert.equal(toolRegistered, false)
  assert.ok(registeredRpc)
  assert.equal(registeredRpc.def.id, "sftp")
  assert.deepEqual(Object.keys(registeredRpc.def.methods).sort(), [
    "download",
    "downloadFolder",
    "list",
    "mkdir",
    "rename",
    "upload",
  ])

  await cleanup()
  assert.equal(disposed, true)
})
