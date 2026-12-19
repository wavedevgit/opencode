import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import plugin, {
  createSftpController,
  parseSftpLsOutput,
  parseSshConfig,
} from "./opencode-sftp.js"

test("parseSftpLsOutput parses folders, files, symlinks, and filenames with spaces", () => {
  const sample = [
    "sftp> pwd",
    "Remote working directory: /srv/app",
    "sftp> ls -la /srv/app",
    "total 48",
    "drwxr-xr-x    5 deploy   deploy       4096 Dec 18 10:20 .",
    "drwxr-xr-x    4 root     root         4096 Dec 10 09:00 ..",
    "-rw-r--r--    1 deploy   deploy       2048 Dec 18 10:15 quarterly report 2026.pdf",
    "drwxr-xr-x    2 deploy   deploy       4096 Dec 18 10:12 Build Artifacts",
    "lrwxrwxrwx    1 deploy   deploy         14 Dec 18 10:11 current -> releases/v1.2",
    "-rw-r--r--    1 deploy   deploy        128 Jan  4  2025 alpha.txt",
  ].join("\n")

  const entries = parseSftpLsOutput(sample, "/srv/app")
  assert.equal(entries.length, 4)

  // Directories sorted first, then files alphabetically.
  assert.deepEqual(
    entries.map((e) => ({ name: e.name, isDir: e.isDir, path: e.path, size: e.size })),
    [
      { name: "Build Artifacts", isDir: true, path: "/srv/app/Build Artifacts", size: 4096 },
      { name: "alpha.txt", isDir: false, path: "/srv/app/alpha.txt", size: 128 },
      { name: "current", isDir: false, path: "/srv/app/current", size: 14 },
      { name: "quarterly report 2026.pdf", isDir: false, path: "/srv/app/quarterly report 2026.pdf", size: 2048 },
    ],
  )
})

test("parseSshConfig extracts named hosts and skips wildcard entries", () => {
  const config = `
# Global defaults
Host *
  ServerAliveInterval 60

Host prod-web
  HostName 10.0.1.20
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host staging?
  HostName 10.0.1.21

Host db-primary analytics
  HostName 10.0.2.50
  User postgres
`

  const hosts = parseSshConfig(config)
  assert.equal(hosts.length, 3)
  assert.deepEqual(hosts[0], {
    id: "ssh:prod-web",
    name: "prod-web",
    sshAlias: "prod-web",
    host: "10.0.1.20",
    port: 2222,
    user: "deploy",
    identityFile: "~/.ssh/id_ed25519",
    source: "ssh_config",
  })
  assert.equal(hosts[1].name, "db-primary")
  assert.equal(hosts[1].host, "10.0.2.50")
  assert.equal(hosts[1].user, "postgres")
  assert.equal(hosts[2].name, "analytics")
})

test("server mode supports list, mkdir, upload, and download round-trip", async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-test-"))
  try {
    const controller = createSftpController({
      defaultServerDir: tempDir,
      profilesPath: path.join(tempDir, "profiles.json"),
      sshConfigPath: path.join(tempDir, "no-ssh-config"),
    })

    const subDir = path.join(tempDir, "nested folder")
    const mk = await controller.mkdir({ mode: "server", remotePath: subDir })
    assert.equal(mk.ok, true)
    assert.equal(mk.remotePath, subDir)

    const payload = Buffer.from("Hello SFTP world!\nBinary: \x00\x01\x02", "utf8")
    const up = await controller.upload({
      mode: "server",
      remoteDir: subDir,
      fileName: "greeting.txt",
      contentBase64: payload.toString("base64"),
    })
    assert.equal(up.ok, true)
    assert.equal(up.size, payload.length)

    const rootList = await controller.list({ mode: "server", path: tempDir })
    assert.equal(rootList.ok, true)
    assert.equal(rootList.mode, "server")
    assert.equal(rootList.entries.length, 1)
    assert.equal(rootList.entries[0].name, "nested folder")
    assert.equal(rootList.entries[0].isDir, true)

    const subList = await controller.list({ mode: "server", path: subDir })
    assert.equal(subList.entries.length, 1)
    assert.equal(subList.entries[0].name, "greeting.txt")
    assert.equal(subList.entries[0].isDir, false)

    const dl = await controller.download({ mode: "server", remotePath: up.remotePath })
    assert.equal(dl.ok, true)
    assert.equal(dl.name, "greeting.txt")
    assert.equal(dl.size, payload.length)
    assert.deepEqual(Buffer.from(dl.contentBase64, "base64"), payload)
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  }
})

test("profiles save, list, and delete persist atomically and include ssh config hosts", async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "opencode-sftp-profiles-"))
  try {
    const profilesPath = path.join(tempDir, "sftp-profiles.json")
    const sshConfigPath = path.join(tempDir, "ssh_config")
    await fs.promises.writeFile(
      sshConfigPath,
      "Host devbox\n  HostName 192.168.1.10\n  User ubuntu\n",
      "utf8",
    )

    const controller = createSftpController({ profilesPath, sshConfigPath })

    const saved = await controller.profiles({
      action: "save",
      name: "Production",
      host: "prod.example.com",
      port: 2200,
      user: "deploy",
      identityFile: "~/.ssh/prod_key",
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.profile.name, "Production")
    assert.equal(saved.profile.port, 2200)

    const listed = await controller.profiles({ action: "list" })
    assert.equal(listed.saved.length, 1)
    assert.equal(listed.sshConfig.length, 1)
    assert.equal(listed.profiles.length, 2)
    assert.equal(listed.profiles[0].id, saved.profile.id)
    assert.equal(listed.profiles[1].id, "ssh:devbox")

    const deleted = await controller.profiles({ action: "delete", id: saved.profile.id })
    assert.equal(deleted.ok, true)
    assert.equal(deleted.deleted, true)

    const afterDelete = await controller.profiles({ action: "list" })
    assert.equal(afterDelete.saved.length, 0)
    assert.equal(afterDelete.profiles.length, 1)
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  }
})

test("plugin setup registers only RPC id 'sftp' and zero AI tools", async () => {
  let registeredRpc = null
  let toolRegistered = false
  let disposed = false

  const ctx = {
    location: { directory: os.tmpdir() },
    rpc: {
      async register(def, handlers) {
        registeredRpc = { def, handlers }
        return {
          async dispose() {
            disposed = true
          },
        }
      },
    },
    tool: {
      async register() {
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
    "list",
    "mkdir",
    "profiles",
    "upload",
  ])

  await cleanup()
  assert.equal(disposed, true)
})
