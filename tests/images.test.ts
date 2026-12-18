import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { backends } from "../server/agent/models";
import type { AssetSummary, RunEvent } from "../shared/protocol";
import { readEvents, setup } from "./helpers";

const original = backends.forRun;
afterEach(() => {
  backends.forRun = original;
});

function scripted(responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) {
  const faux = fauxProvider({ provider: `faux-img-${Math.random()}` });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  backends.forRun = () => ({ models, model: faux.getModel() as Model<Api>, fallbacks: [] });
}

describe("generate_image", () => {
  it("stores the image, serves it at /a/:id, lists it and reports it live", async () => {
    let imagePath = "";
    scripted([
      fauxAssistantMessage([fauxToolCall("generate_image", { name: "hero", prompt: "a cozy reading nook, warm light, no text" })], { stopReason: "toolUse" }),
      (context) => {
        // Taken from the tool result the model received (the tool's description has an example path too).
        imagePath = JSON.stringify(context).match(/ at (\/a\/[\w-]{16}\.\w+)/)?.[1] ?? "";
        return fauxAssistantMessage([fauxToolCall("write_file", { path: "src/main.tsx", content: `document.body.innerHTML = '<img src="${imagePath}">';` })], {
          stopReason: "toolUse",
        });
      },
      fauxAssistantMessage([fauxText("做好了。")]),
    ]);

    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做个书店首页" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    expect(events.at(-1)).toMatchObject({ status: "done" });

    // The model was given the path, and the event stream announced the asset.
    expect(imagePath).toMatch(/^\/a\/[\w-]{16}\.svg$/);
    const created = events.find((e): e is Extract<RunEvent, { type: "asset_created" }> => e.type === "asset_created");
    expect(created?.asset).toMatchObject({ path: imagePath, name: "hero", width: 1024, height: 576 });
    // The tool card's summary is the path, so the chat can show a thumbnail.
    expect(events.some((e) => e.type === "tool_finished" && e.summary === imagePath)).toBe(true);

    const list = (await (await call(`/api/projects/${project.id}/assets`)).json()) as AssetSummary[];
    expect(list.map((a) => a.path)).toEqual([imagePath]);

    const img = await call(imagePath);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/svg+xml");
    expect(img.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    expect(await img.text()).toContain("<svg");
    expect((await call("/a/does-not-exist.png")).status).toBe(404);
  });

  it("refuses more than the per-run limit and tells the model to reuse images", async () => {
    const calls = Array.from({ length: 5 }, (_, i) => fauxToolCall("generate_image", { name: `img${i}`, prompt: `picture ${i}` }));
    scripted([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("好。")])]);
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "很多图" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    const finished = events.filter((e): e is Extract<RunEvent, { type: "tool_finished" }> => e.type === "tool_finished");
    expect(finished.filter((e) => e.ok)).toHaveLength(4);
    expect(finished.find((e) => !e.ok)?.summary).toMatch(/Image limit reached.*Reuse/);
    expect(((await (await call(`/api/projects/${project.id}/assets`)).json()) as unknown[]).length).toBe(4);
  });
});
