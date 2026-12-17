import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPreview, verifyPackages } from "../server/preview";

describe("verifyPackages", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports packages the CDN cannot serve, but not network hiccups", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("missing")) return new Response("not found", { status: 404 });
      if (url.includes("flaky")) throw new TypeError("network down");
      return new Response("export default 1");
    });
    const errors = await verifyPackages({
      ok: "https://esm.sh/ok",
      "missing-pkg": "https://esm.sh/missing-pkg",
      flaky: "https://esm.sh/flaky",
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/"missing-pkg".*HTTP 404/);
  });
});

const files = (o: Record<string, string>) => new Map(Object.entries(o));

describe("buildPreview", () => {
  it("bundles local modules, CSS and maps npm imports to the CDN", async () => {
    const r = await buildPreview(
      files({
        "src/main.tsx": `import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
createRoot(document.getElementById("root")!).render(<App />);`,
        "src/App.tsx": `import { Heart } from "lucide-react";
import { label } from "./lib/util";
export default function App() { return <h1><Heart />{label}</h1>; }`,
        "src/lib/util.ts": `export const label: string = "hi $& there";`,
        "src/index.css": `h1 { color: red; }`,
      }),
    );
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.html).toContain('<div id="root"></div>');
    expect(r.html).toContain('"lucide-react":"https://esm.sh/lucide-react?external=react,react-dom"');
    expect(r.html).toContain('"react":"https://esm.sh/react@19.1.0"');
    expect(r.html).toContain("color: red");
    expect(r.html).toContain("hi $& there"); // inserted literally, not as a replace pattern
    expect(r.html).toContain("atoms-preview"); // runtime error bridge
  });

  it("reports compile errors with file and line", async () => {
    const r = await buildPreview(files({ "src/main.tsx": "const x = ;\n" }));
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/src\/main\.tsx:1:/);
    expect(r.html).toContain("Build failed");
  });

  it("reports missing local imports and a missing entry", async () => {
    const r = await buildPreview(files({ "src/main.tsx": 'import "./nope";' }));
    expect(r.errors.join()).toMatch(/Cannot find "\.\/nope"/);
    const r2 = await buildPreview(files({ "src/App.tsx": "" }));
    expect(r2.errors[0]).toMatch(/No entry file/);
  });

  it("uses the project's index.html and strips local dev script tags", async () => {
    const r = await buildPreview(
      files({
        "index.html": `<html><head><title>Mine</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
        "src/main.tsx": `document.title = "ok";`,
      }),
    );
    expect(r.ok).toBe(true);
    expect(r.html).toContain("<title>Mine</title>");
    expect(r.html).not.toContain('src="/src/main.tsx"');
  });
});
