import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { backends } from "../server/agent/models";
import type { Block, ProjectDetail } from "../shared/protocol";
import { readEvents, setup } from "./helpers";

const original = backends.forRun;
afterEach(() => {
  backends.forRun = original;
});

const plans = (d: ProjectDetail) =>
  d.messages.flatMap((m) => m.blocks).filter((b): b is Extract<Block, { type: "plan" }> => b.type === "plan");

describe("plan mode", () => {
  it("Mike proposes a plan without touching files; approving it starts Alex's build", async () => {
    const { call, db } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器", mode: "plan" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    const events = await readEvents(await call(`/api/runs/${runId}/events`));
    expect(events.at(-1)).toMatchObject({ type: "run_finished", status: "done" });
    expect(events.find((e) => e.type === "message_started")).toMatchObject({ agent: "mike" });

    let detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.files).toEqual([]); // planning changes nothing
    expect(detail.versions).toEqual([]);
    expect(db.getTranscript(project.id)).toBeUndefined(); // Mike's run does not become Alex's history
    const [plan] = plans(detail);
    expect(plan).toMatchObject({ title: "本地保存的计数器", status: "pending" });
    expect(plan!.markdown).toContain("## 任务拆分");
    // The plan card is on Mike's answer row, not folded into a step.
    const planRow = detail.messages.find((m) => m.blocks.some((b) => b.type === "plan"))!;
    expect(planRow).toMatchObject({ agent: "mike", kind: "message" });

    const approve = await call(`/api/projects/${project.id}/plans/${plan!.planId}/approve`, { method: "POST" });
    expect(approve.status).toBe(201);
    const { runId: buildRun, userMessage } = (await approve.json()) as { runId: string; userMessage: { blocks: Block[] } };
    expect(userMessage.blocks).toEqual([{ type: "text", text: "批准了计划「本地保存的计数器」，开始构建" }]);
    const buildEvents = await readEvents(await call(`/api/runs/${buildRun}/events`));
    expect(buildEvents.find((e) => e.type === "message_started")).toMatchObject({ agent: "alex" });
    expect(buildEvents.at(-1)).toMatchObject({ status: "done" });

    detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(detail.files).toContain("src/App.tsx");
    expect(plans(detail)[0]!.status).toBe("approved");
    // Alex received the full plan, while the chat shows the short approval line.
    const transcript = JSON.stringify(db.getTranscript(project.id));
    expect(transcript).toContain("The user approved this plan");
    expect(transcript).toContain("## 任务拆分");

    expect((await call(`/api/projects/${project.id}/plans/${plan!.planId}/approve`, { method: "POST" })).status).toBe(409);
  });

  it("revises the previous plan when the user replies with feedback in plan mode", async () => {
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器", mode: "plan" }) });
    const { project, runId } = (await res.json()) as { project: { id: string }; runId: string };
    await readEvents(await call(`/api/runs/${runId}/events`));

    let sawPreviousPlan = false;
    const faux = fauxProvider({ provider: "faux-plan-rev" });
    faux.setResponses([
      (context) => {
        sawPreviousPlan = JSON.stringify(context).includes("Previous plan (pending)");
        return fauxAssistantMessage(
          [fauxToolCall("submit_plan", { title: "计数器（带重置）", summary: "加上重置按钮。", markdown: "## 目标\n计数器，增加重置按钮，刷新后保留数据，界面简洁。\n\n## 核心功能\n- 加一、减一、重置\n- 刷新后保留计数\n\n## 任务拆分\n1. T1 布局与样式\n2. T2 计数与本地保存\n3. T3 重置按钮与确认" })],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage([fauxText("改好了，请再看一下。")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    backends.forRun = () => ({ models, model: faux.getModel() as Model<Api>, fallbacks: [] });

    const send = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "再加一个重置按钮", mode: "plan" }) });
    const { runId: rev } = (await send.json()) as { runId: string };
    expect((await readEvents(await call(`/api/runs/${rev}/events`))).at(-1)).toMatchObject({ status: "done" });
    expect(sawPreviousPlan).toBe(true);
    const detail = (await (await call(`/api/projects/${project.id}`)).json()) as ProjectDetail;
    expect(plans(detail).map((p) => p.title)).toEqual(["本地保存的计数器", "计数器（带重置）"]);
  });

  it("reports an error when Mike finishes without submitting a plan", async () => {
    const faux = fauxProvider({ provider: "faux-plan-none" });
    faux.setResponses([fauxAssistantMessage([fauxText("我觉得可以做。")])]);
    const models = createModels();
    models.setProvider(faux.provider);
    backends.forRun = () => ({ models, model: faux.getModel() as Model<Api>, fallbacks: [] });
    const { call } = setup();
    const res = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "随便", mode: "plan" }) });
    const { runId } = (await res.json()) as { runId: string };
    expect((await readEvents(await call(`/api/runs/${runId}/events`))).at(-1)).toMatchObject({ status: "error", error: expect.stringMatching(/没有提交计划/) });
  });
});
