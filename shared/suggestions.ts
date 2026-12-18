// Next-step suggestions: the agent ends its final reply with up to three
// <next>…</next> tags. They are shown as buttons instead of text.

const TAG = /<next>([\s\S]*?)<\/next>/g;

export function splitSuggestions(text: string): { text: string; suggestions: string[] } {
  const suggestions: string[] = [];
  let body = text.replace(TAG, (_, s: string) => {
    const t = s.trim();
    if (t && suggestions.length < 3) suggestions.push(t);
    return "";
  });
  // While streaming, hide a tag that has started but not closed yet (e.g. "<ne" or "<next>加一").
  body = body.replace(/<(n(e(x(t(>[\s\S]*)?)?)?)?)?$/, "");
  return { text: body.replace(/\n{3,}/g, "\n\n").trimEnd(), suggestions };
}
