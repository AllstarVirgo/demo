import { afterEach, describe, expect, it } from "vitest";
import { judgeLanes, parseJudgeReply, sourceForJudge } from "../server/agent/judge";
import { backends } from "../server/agent/models";
import type { RaceCheck } from "../shared/protocol";
import { fakeJudge } from "./helpers";

const original = backends.forJudge;
afterEach(() => {
  backends.forJudge = original;
});

const checks: RaceCheck[] = [{ key: "build", label: "构建", ok: true }];
const files = (marker: string) => new Map([["src/App.tsx", `export default () => <p>${marker}</p>;`]]);

describe("judge", () => {
  it("parses a reply, clamping scores and rejecting incomplete ones", () => {
    const reply = 'blah ```json\n{"candidates":[{"id":"a","requirement":12,"interaction":0,"visual":"7","code":5,"comment":"好"},{"id":"B","requirement":6,"interaction":6,"visual":6,"code":6}],"best":"b","reason":"r"}```';
    const r = parseJudgeReply(reply, ["A", "B"])!;
    expect(r.scores.A).toMatchObject({ requirement: 10, interaction: 1, visual: 7, code: 5, comment: "好" });
    expect(r.best).toBe("B");
    expect(parseJudgeReply(reply, ["A", "B", "C"])).toBeNull(); // C not scored
    expect(parseJudgeReply("no json here", ["A"])).toBeNull();
  });

  it("shows the source entry-first and within the budget", () => {
    const src = sourceForJudge(
      new Map([
        ["src/index.css", "body{}"],
        ["src/components/List.tsx", "x".repeat(500)],
        ["src/App.tsx", "app"],
        ["src/main.tsx", "main"],
        ["src/zzz.tsx", "z"],
        ["public/logo.svg", "<svg/>"],
      ]),
      560,
    );
    expect(src.indexOf("src/main.tsx")).toBeLessThan(src.indexOf("src/App.tsx"));
    expect(src.indexOf("src/App.tsx")).toBeLessThan(src.indexOf("src/components/List.tsx"));
    expect(src).not.toContain("logo.svg");
    expect(src).toContain("未展示");
  });

  it("anonymizes and reorders the lanes between passes, and averages the passes", async () => {
    const calls = fakeJudge((section) => (section.includes("GOOD") ? 9 : 4));
    const r = await judgeLanes("做一个计数器", [
      { laneId: "lane-x", files: files("BAD"), checks },
      { laneId: "lane-y", files: files("GOOD"), checks },
    ]);
    expect(calls).toHaveLength(2);
    const prompts = calls.map((c) => JSON.stringify(c.messages));
    // Opposite orders: whichever lane is A in one pass is B in the other.
    const firstIsGood = (p: string) => p.indexOf("GOOD") < p.indexOf("BAD");
    expect(firstIsGood(prompts[0]!)).not.toBe(firstIsGood(prompts[1]!));
    expect(prompts.join()).not.toContain("lane-");
    expect(r.qualities["lane-y"]!.total).toBe(90);
    expect(r.qualities["lane-x"]!.total).toBe(40);
    expect(r.vision).toBe(false);
  });

  it("names lanes by model in its reason, never by the pass's labels", async () => {
    fakeJudge(() => 6);
    const r = await judgeLanes("需求", [
      { laneId: "a", files: files("A"), checks, displayName: "Model-One" },
      { laneId: "b", files: files("B"), checks, displayName: "Model-Two" },
    ]);
    // The fake judge comments "方案<label>" on each lane: rewritten to that lane's own name.
    expect(r.qualities.a!.comment).toBe("Model-One");
    expect(r.qualities.b!.comment).toBe("Model-Two");
  });

  it("rewrites labels written either way round", async () => {
    fakeJudge(() => 6, { comment: (l) => `${l}方案最完整` });
    const r = await judgeLanes("需求", [
      { laneId: "a", files: files("A"), checks, displayName: "One" },
      { laneId: "b", files: files("B"), checks, displayName: "Two" },
    ]);
    expect(r.qualities.a!.comment).toBe("One最完整");
    expect(r.qualities.b!.comment).toBe("Two最完整");
  });

  it("only shows a reason that argues for the lane that wins on average", async () => {
    // The fake judge always names its first-listed lane best: the two passes (opposite orders) disagree.
    fakeJudge((section) => (section.includes("GOOD") ? 8 : 6));
    const r = await judgeLanes("需求", [
      { laneId: "x", files: files("BAD"), checks },
      { laneId: "y", files: files("GOOD"), checks },
    ]);
    // One pass listed GOOD first and named it best: its reason is the one shown.
    expect(r.note).toBe("理由");
  });

  it("sends screenshots to a vision judge", async () => {
    const calls = fakeJudge(() => 7, { vision: true });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const r = await judgeLanes("需求", [
      { laneId: "a", files: files("A"), checks, screenshot: jpeg },
      { laneId: "b", files: files("B"), checks, screenshot: jpeg },
    ]);
    expect(r.vision).toBe(true);
    const images = (calls[0]!.messages.at(-1)!.content as { type: string }[]).filter((p) => p.type === "image");
    expect(images).toHaveLength(2);
  });

  it("fails when every pass fails", async () => {
    fakeJudge(() => 5, { fail: true });
    await expect(judgeLanes("需求", [{ laneId: "a", files: files("A"), checks }, { laneId: "b", files: files("B"), checks }])).rejects.toThrow();
  });
});
