import { describe, expect, it } from "vitest";
import { splitSuggestions } from "../shared/suggestions";

describe("splitSuggestions", () => {
  it("takes up to three <next> tags out of the text", () => {
    const r = splitSuggestions("做好了。\n\n<next>加导出</next>\n<next> 加深色模式 </next>\n<next>加统计</next>\n<next>第四个</next>");
    expect(r.text).toBe("做好了。");
    expect(r.suggestions).toEqual(["加导出", "加深色模式", "加统计"]);
  });

  it("hides a tag that is still being streamed", () => {
    expect(splitSuggestions("做好了。\n<ne").text).toBe("做好了。");
    expect(splitSuggestions("做好了。\n<next>加一").text).toBe("做好了。");
    expect(splitSuggestions("做好了。\n<next>加导出</next>\n<next>加").suggestions).toEqual(["加导出"]);
  });

  it("leaves ordinary text alone", () => {
    expect(splitSuggestions("用 <b> 标签和 x < y 都没关系")).toEqual({ text: "用 <b> 标签和 x < y 都没关系", suggestions: [] });
  });
});
