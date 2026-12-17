# Atoms Demo

A small, working take on [Atoms](https://atoms.dev): describe an app in one sentence, an AI engineer agent writes a multi-file React app, and you see it running next to the chat. Keep chatting to change it; every run is saved as a version you can preview or restore.

## Run locally

```bash
npm install
cp .env.example .env.local   # add SILICONFLOW_API_KEY; without it a scripted offline model is used
npm run dev                  # web on http://localhost:5173, API on :8787
```

Production: `npm run build && npm start` (one Node process serves the API and the built SPA, port `PORT`, data in `DATA_DIR`). Requires Node.js >= 22.19.

`npm test` runs unit tests plus end-to-end agent runs through the real agent loop with the scripted model.

## How it works

| Part | Choice | Why |
|---|---|---|
| Agent runtime | [`pi-agent-core`](https://github.com/badlogic/pi-mono) | Tool loop, streaming events, abort and steering out of the box; model-agnostic via `pi-ai` |
| Model | DeepSeek on SiliconFlow (OpenAI-compatible) | Configurable in `.env.local` |
| Agent tools | `list_files` `read_file` `write_file` `edit_file` `delete_file` `check_build` | Operate on a virtual file system in the database, never the server's disk; no shell |
| Preview | esbuild bundles the project server-side; npm imports load from esm.sh via an import map | Real multi-file apps with no install step; build errors go straight back to the agent |
| Isolation | Preview runs in a sandboxed `srcdoc` iframe without `allow-same-origin` | Generated code cannot read cookies or call the API |
| Streaming | Server-Sent Events with sequence ids | A refresh mid-run replays from where the client left off |
| Persistence | SQLite (`node:sqlite`) | Projects, messages, versions, files and the agent transcript survive restarts |
| Identity | Anonymous cookie, no sign-up | Each browser sees only its own projects; daily run limit per browser |

```
server/
  app.ts          HTTP API + SSE
  agent/          runner (pi Agent -> UI events), tools, prompt, model setup, offline script
  preview.ts      esbuild bundler + runtime error bridge
  vfs.ts          pure file operations used by the tools
  db.ts           SQLite schema and queries
  run-hub.ts      in-memory event fan-out with replay
shared/protocol.ts  event types + the reducer both server and client use to render messages
web/src/          React SPA (home, workspace: chat, preview, code)
```
