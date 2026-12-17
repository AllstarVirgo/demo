import { describe, expect, it, vi } from "vitest";
import { compactTranscript, startOfRecentTurns, transcriptChars } from "../server/agent/compaction";
import { config } from "../server/config";
import { readEvents, setup } from "./helpers";

const big = (label: string) => `${label}\n${"x".repeat(5000)}`;

// A transcript shaped like real runs: system, user, assistant tool calls, tool results.
function sample() {
  return [
    { role: "system", content: "You are Alex", timestamp: 1 },
    { role: "user", content: "做一个记账本", timestamp: 2 },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "先写 App。" },
        { type: "toolCall", id: "c1", name: "write_file", arguments: { path: "src/App.tsx", content: big("APP") } },
      ],
    },
    { role: "toolResult", toolCallId: "c1", toolName: "write_file", content: [{ type: "text", text: "Created src/App.tsx" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c2", name: "read_file", arguments: { path: "src/App.tsx" } }] },
    { role: "toolResult", toolCallId: "c2", toolName: "read_file", content: [{ type: "text", text: big("APP") }], isError: false },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c3", name: "edit_file", arguments: { path: "src/App.tsx", old_text: "a", new_text: big("NEW") } }],
    },
    { role: "toolResult", toolCallId: "c3", toolName: "edit_file", content: [{ type: "text", text: "Edited src/App.tsx" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c4", name: "check_build", arguments: {} }] },
    { role: "toolResult", toolCallId: "c4", toolName: "check_build", content: [{ type: "text", text: big("Build failed: x") }], isError: true },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "完成了。" }] },
  ] as never[];
}

describe("compactTranscript", () => {
  it("drops file bodies and long errors but keeps structure, ids, paths and prose", () => {
    const input = sample();
    const snapshot = JSON.stringify(input);
    const out = compactTranscript(input) as any[];

    expect(JSON.stringify(input)).toBe(snapshot); // input not mutated
    expect(out).toHaveLength(input.length);
    expect(transcriptChars(out)).toBeLessThan(transcriptChars(input) / 4);

    expect(out[2].content[0].text).toBe("先写 App。");
    expect(out[2].content[1]).toMatchObject({ id: "c1", name: "write_file", arguments: { path: "src/App.tsx" } });
    expect(out[2].content[1].arguments.content).toMatch(/^\[write_file content: 5004 chars omitted.*read_file/);
    expect(out[5].content[0].text).toMatch(/^\[read_file result: 5004 chars omitted/);
    expect(out[6].content[0].arguments.old_text).toBe("a"); // short text kept
    expect(out[6].content[0].arguments.new_text).toMatch(/^\[edit_file new_text/);
    expect(out[9].content[0].text).toMatch(/^Build failed: x\n/); // error keeps its beginning
    expect(out[9].content[0].text).toMatch(/more chars of this error omitted\]$/);
    // Untouched messages are the same objects (cheap, and stable for prompt caching).
    expect(out[0]).toBe(input[0]);
    expect(out[3]).toBe(input[3]);
    expect(out[10]).toBe(input[10]);
  });

  it("keeps everything from keepFrom on verbatim, and is idempotent", () => {
    const input = sample();
    const keepFrom = startOfRecentTurns(input, 2); // the last two assistant turns
    expect(keepFrom).toBe(8);
    const out = compactTranscript(input, keepFrom) as any[];
    expect(out[9]).toBe(input[9]); // recent long error untouched
    expect(out[5].content[0].text).toMatch(/omitted/);
    expect(compactTranscript(out as never[], keepFrom)).toEqual(out);
  });

  it("startOfRecentTurns returns 0 when there are fewer turns", () => {
    expect(startOfRecentTurns(sample(), 99)).toBe(0);
  });
});

describe("compaction in runs", () => {
  it("compacts older turns within a run through prepareNextTurn once over the threshold", async () => {
    const saved = { ...config.limits };
    config.limits.compactAboveChars = 1; // force it for this short scripted run
    config.limits.keepRecentTurns = 1;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { call } = setup();
      const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器" }) });
      const { runId } = (await created.json()) as { runId: string };
      expect((await readEvents(await call(`/api/runs/${runId}/events`))).at(-1)).toMatchObject({ status: "done" });
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("[compact]") && l.includes(" turn "));
      // Logged only when something was actually compacted: once the turn that wrote the files is no
      // longer the most recent one, App.tsx's body (~1.1k chars; the scripted files are tiny) goes.
      expect(lines.length).toBeGreaterThan(0);
      const [, before, after] = lines[0]!.match(/: (\d+) -> (\d+) chars/)!.map(Number);
      expect(before! - after!).toBeGreaterThan(800);
    } finally {
      Object.assign(config.limits, saved);
      log.mockRestore();
    }
  });

  it("a follow-up run starts without the previous run's file bodies", async () => {
    const { call, db } = setup();
    const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "做一个计数器" }) });
    const { project, runId } = (await created.json()) as { project: { id: string }; runId: string };
    await readEvents(await call(`/api/runs/${runId}/events`));
    const appSource = db.getFiles(project.id).get("src/App.tsx")!;
    expect(JSON.stringify(db.getTranscript(project.id))).toContain(JSON.stringify(appSource).slice(1, 200));

    const second = await call(`/api/projects/${project.id}/messages`, { method: "POST", body: JSON.stringify({ text: "改一下标题" }) });
    const { runId: run2 } = (await second.json()) as { runId: string };
    expect((await readEvents(await call(`/api/runs/${run2}/events`))).at(-1)).toMatchObject({ status: "done" });

    const t = db.getTranscript(project.id) as any[];
    const firstRunWrite = t
      .flatMap((m) => (m.role === "assistant" ? m.content : []))
      .find((c: any) => c.type === "toolCall" && c.name === "write_file" && c.arguments.path === "src/App.tsx");
    expect(firstRunWrite.arguments.content).toMatch(/chars omitted/);
    // The new run was told which files exist.
    const lastUser = t.filter((m) => m.role === "user").at(-1);
    expect(JSON.stringify(lastUser.content)).toContain("Current project files: src/App.tsx, src/index.css, src/main.tsx");
  });
});
