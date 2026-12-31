# Contributing to cli-agent-mcp

Thank you for your interest in contributing to **cli-agent-mcp**!

## Design Principles

1. **Zero Runtime Dependencies**: Keep `package.json` free of runtime `dependencies` so users can run the server directly with Node.js `>=22.13` without `npm install`.
2. **Multi-Instance Safety**: Any change touching session state, worker lifecycle, or log rotation must preserve cross-process SQLite consistency (`src/session-store.mjs`).
3. **Privacy & Safety**: Never commit files under `runs/`, local credentials, or machine-specific paths. All CLI arguments must remain validated server-side.

## Local Development Workflow

```bash
# 1. Run syntax checks
for f in src/*.mjs src/ui/monitor-app.js scripts/*.mjs test/*.mjs; do
  node --check "$f"
done

# 2. Run offline test suite (no API credits consumed)
npm test

# 3. Verify npm package contents
npm run pack:check
```

## Rebuilding the Monitor UI Bundle

`src/ui/monitor.html` is compiled from `src/ui/monitor-app.js` and `scripts/build-ui.mjs`. To keep the repository free of `node_modules`, install build-only dependencies in a separate directory:

```bash
mkdir -p /tmp/cli-agent-ui-build
cd /tmp/cli-agent-ui-build
npm init -y
npm install esbuild @modelcontextprotocol/ext-apps

# Build from the repository root:
CLI_AGENT_UI_BUILD_NODE_MODULES=/tmp/cli-agent-ui-build/node_modules npm run build:ui
```

On Windows PowerShell:

```powershell
$env:CLI_AGENT_UI_BUILD_NODE_MODULES = "C:\path\to\scratch\ui-build\node_modules"
npm run build:ui
```

## License

By contributing, you agree that your contributions will be licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0-only)** as specified in [LICENSE](./LICENSE).
