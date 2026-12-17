import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backends } from "../server/agent/models";
import type { ProjectDetail } from "../shared/protocol";
import { readEvents, setup } from "./helpers";

const original = backends.forRun;
afterEach(() => {
  backends.forRun = original;
});

describe("model fallback", () => {
  it("switches to the fallback model when the main one fails mid-run, keeping the work done", async () => {
    const seen: string[] = [];
    const faux = fauxProvider({ provider: "faux-fb", models: [{ id: "main" }, { id: "backup" }] });
    const step = (msg: ReturnType<typeof fauxAssistantMessage>) => (_c: unknown, _o: unknown, _s: unknown, model: Model<string>) => {
      seen.push(model.id);
      return msg;
    };
    faux.setResponses([
      step(fauxAssistantMessage([fauxToolCall("write_file", { path: "src/main.tsx", content: 'document.body.textContent = "hi";' })], { stopReason: "toolUse" })),
      step(fauxAssistantMessage([], { stopReason: "error", errorMessage: '500 {"code":50507,"message":"Request failed: Unknown error."}' })),
      step(fauxAssistantMessage([fauxToolCall("check_build", {})], { stopReason: "toolUse" })),
      step(fauxAssistantMessage([fauxText("完成。")])),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    backends.forRun = () => ({ models, model: faux.getModel("main") as Model<Api>, fallbacks: [faux.getModel("backup") as Model<Api>] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { call, db } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做个页面" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    warn.mockRestore();

    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "done" });
    expect(seen).toEqual(["main", "main", "backup", "backup"]);
    expect(db.getFiles(project.id).get("src/main.tsx")).toContain("hi"); // work before the failure is kept
    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    const text = JSON.stringify(detail.messages);
    expect(text).toContain("已自动切换到备用模型 backup");
    expect(text).not.toContain("模型调用失败");
    // The failed turn is not left in the model-facing history.
    const transcript = db.getTranscript(project.id) as { stopReason?: string }[];
    expect(transcript.some((m) => m.stopReason === "error")).toBe(false);
  });

  it("reports the error when every model fails", async () => {
    const faux = fauxProvider({ provider: "faux-fb2", models: [{ id: "main" }, { id: "backup" }] });
    const fail = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" });
    faux.setResponses([fail(), fail()]);
    const models = createModels();
    models.setProvider(faux.provider);
    backends.forRun = () => ({ models, model: faux.getModel("main") as Model<Api>, fallbacks: [faux.getModel("backup") as Model<Api>] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做个页面" }) });
    const { runId } = (await res.json()) as { runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    warn.mockRestore();
    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "error" });
    expect((events.at(-1) as { error: string }).error).toMatch(/模型调用失败：503/);
  });
});
