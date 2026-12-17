import { describe, expect, it } from "vitest";
import { unwrapArgs } from "../server/agent/tools";

// Shapes observed from DeepSeek on SiliconFlow for long write_file calls.
describe("unwrapArgs", () => {
  it("lifts fields nested under an 'arguments' object", () => {
    expect(unwrapArgs({ content: "x", arguments: { path: "src/a.tsx" } })).toEqual({ content: "x", path: "src/a.tsx" });
  });

  it("parses an 'arguments' JSON string when it is valid", () => {
    expect(unwrapArgs({ arguments: '{"path":"a.ts","content":"y"}' })).toEqual({ path: "a.ts", content: "y" });
  });

  it("drops an unparseable wrapper so validation reports the real missing fields", () => {
    expect(unwrapArgs({ arguments: '{"content": import x' })).toEqual({});
  });

  it("keeps top-level values over nested ones and leaves normal args alone", () => {
    expect(unwrapArgs({ path: "top.ts", arguments: { path: "nested.ts" } })).toEqual({ path: "top.ts" });
    const normal = { path: "a.ts", content: "z" };
    expect(unwrapArgs(normal)).toEqual(normal);
  });
});
