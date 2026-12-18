import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { backends } from "../server/agent/models";
import type { ProjectDetail } from "../shared/protocol";
import { readEvents, setup } from "./helpers";

const original = backends.forRun;
afterEach(() => {
  backends.forRun = original;
});

describe("messages sent while the agent is working", () => {
  it("reach the running agent after its current step and appear in order", async () => {
    const { call, db } = setup();
    let projectId!: string;
    let ready!: () => void;
    const created = new Promise<void>((r) => (ready = r));
    let steerStatus = 0;
    let contextSawSteer = false;

    const faux = fauxProvider({ provider: "faux-steer" });
    faux.setResponses([
      // Turn 1: while the model "works", the user sends another message through the API.
      async () => {
        await created;
        const res = await call(`/api/projects/${projectId}/messages`, { method: "POST", body: JSON.stringify({ text: "按钮用红色" }) });
        steerStatus = res.status;
        return fauxAssistantMessage([fauxToolCall("write_file", { path: "src/main.tsx", content: 'document.body.textContent = "hi";' })], {
          stopReason: "toolUse",
        });
      },
      // Turn 2: the interjected message is in the context the model sees.
      (context) => {
        contextSawSteer = JSON.stringify(context).includes("按钮用红色");
        return fauxAssistantMessage([fauxText("好的，已经改成红色。")]);
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    backends.forRun = () => ({ models, model: faux.getModel() as Model<Api>, fallbacks: [] });

    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做个页面" }) });
    const body = (await res.json()) as { project: { id: string }; runId: string };
    projectId = body.project.id;
    ready();
    const events = await readEvents(await call(`/api/runs/${body.runId}/events`));

    expect(steerStatus).toBe(202);
    expect(contextSawSteer).toBe(true);
    expect(events.some((e) => e.type === "user_message")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "done" });

    const detail = (await (await call(`/api/projects/${projectId}`)).json()) as ProjectDetail;
    const order = detail.messages.map((m) => `${m.role}:${m.kind}`);
    expect(order).toEqual(["user:message", "assistant:step", "user:message", "assistant:message"]);
    expect(detail.messages[2]!.blocks).toEqual([{ type: "text", text: "按钮用红色" }]);
    expect(JSON.stringify(detail.messages[3]!.blocks)).toContain("已经改成红色");
    expect(new Set(detail.messages.map((m) => m.runId))).toEqual(new Set([body.runId]));

    // Both turns of user input are in the model's history (content may be a string or text blocks).
    const transcript = db.getTranscript(projectId) as { role: string; content: string | { text?: string }[] }[];
    const userTexts = transcript
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join("")));
    expect(userTexts).toEqual(["做个页面", "按钮用红色"]);
  });

  it("is refused once no run is accepting input (falls back to starting a new run)", async () => {
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    await readEvents(await call(`/api/runs/${runId}/events`));
    const next = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "改标题" }) });
    expect(next.status).toBe(201); // no active run: a normal new run
  });
});
