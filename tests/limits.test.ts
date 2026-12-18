import { describe, expect, it } from "vitest";
import { config } from "../server/config";
import { client, readEvents, setup } from "./helpers";

describe("daily limits", () => {
  it("refuses new runs per user and site-wide, but keeps existing projects readable", async () => {
    const { app, call } = setup();
    const saved = { ...config.limits };
    config.limits.runsPerUserPerDay = 1;
    config.limits.runsPerDayTotal = 2;
    try {
      const first = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "计数器" }) });
      expect(first.status).toBe(201);
      const { project, runId } = (await first.json()) as { project: { id: string }; runId: string };
      await readEvents(await call(`/api/runs/${runId}/events`));

      // Same user: per-user cap.
      const again = await call("/api/projects", { method: "POST", body: JSON.stringify({ text: "再来一个" }) });
      expect(again.status).toBe(429);
      expect(((await again.json()) as { error: string }).error).toContain("每天 1 次");

      // A second visitor uses up the site-wide budget; a third is refused by it.
      const b = client(app);
      const second = await b("/api/projects", { method: "POST", body: JSON.stringify({ text: "待办" }) });
      expect(second.status).toBe(201);
      await readEvents(await b(`/api/runs/${((await second.json()) as { runId: string }).runId}/events`));
      const c = client(app);
      const third = await c("/api/projects", { method: "POST", body: JSON.stringify({ text: "记账" }) });
      expect(third.status).toBe(429);
      expect(((await third.json()) as { error: string }).error).toContain("全站");

      // Viewing still works.
      expect((await call(`/api/projects/${project.id}`)).status).toBe(200);
    } finally {
      Object.assign(config.limits, saved);
    }
  });
});
