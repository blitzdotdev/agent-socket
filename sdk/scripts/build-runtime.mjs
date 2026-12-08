// dist/runtime.js: the MCP App transport (src/mcp-app.ts) as one classic script
// that sets window.AgentSocket = { connect, pageToolName }. The relay serves it
// as /apps/runtime.js (relay/public/apps, copied by relay/scripts/vendor-runtime.sh),
// and a page without a bundler can load it from anywhere. Run by `npm run build`.

import { build } from "esbuild"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
await build({
  entryPoints: [join(root, "src/mcp-app.ts")],
  outfile: join(root, "dist/runtime.js"),
  bundle: true,
  format: "iife",
  globalName: "AgentSocket",
  target: "es2020",
  minify: true,
  legalComments: "none",
  banner: { js: `/* @agent-socket/sdk ${version}: connect() for both doors (inside a chat and the link). https://github.com/blitzdotdev/agent-socket */` },
  logLevel: "warning",
})
