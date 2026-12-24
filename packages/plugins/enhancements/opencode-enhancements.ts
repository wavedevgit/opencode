// OpenCode Enhanced companion plugin: says which commit each installed enhancement plugin came from.

import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"

const ANY_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const

/** The stamps the desktop app writes as the first line of each plugin it installs, by file name. */
export function installedVersions(dir: string) {
  return Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => /^opencode-[\w-]+\.ts$/.test(name))
      .map((name) => {
        const line = fs.readFileSync(path.join(dir, name), "utf8").split("\n", 1)[0]
        const stamp = /^\/\/ OpenCode Enhanced plugin, commit ([0-9a-f]{7,40}\+?) at (\d+)$/.exec(line)
        return [name, stamp ? { commit: stamp[1], time: Number(stamp[2]) } : null]
      }),
  )
}

export default {
  id: "opencode-enhancements",
  async setup(ctx) {
    const rpc = await ctx.rpc.register(
      {
        id: "enhancements",
        methods: { versions: { input: ANY_OBJECT_SCHEMA, output: ANY_OBJECT_SCHEMA } },
        events: {},
      },
      { versions: async () => ({ plugins: installedVersions(import.meta.dirname) }) },
    )
    return () => rpc.dispose()
  },
} satisfies Plugin.Plugin
