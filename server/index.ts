import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app";
import { config } from "./config";
import { openDb } from "./db";
import { RunHub } from "./run-hub";

const db = openDb(path.join(config.dataDir, "atoms.db"));
const hub = new RunHub();
const app = createApp({ db, hub });

if (config.isProd) {
  // Serve the built SPA; unknown non-API paths fall back to index.html for client routing.
  app.use("/*", serveStatic({ root: "./dist" }));
  app.get("*", serveStatic({ path: "./dist/index.html" }));
}

serve({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
  console.log(`atoms-demo listening on http://localhost:${info.port} (llm: ${config.llmProvider})`);
});
