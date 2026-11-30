import { describe, expect, it } from "vitest";
import { ThinkTagSplitter } from "../src/client.ts";

function run(chunks: string[]) {
  const s = new ThinkTagSplitter();
  const parts = [...chunks.flatMap((c) => s.push(c)), ...s.flush()];
  const pick = (kind: string) => parts.filter((p) => p.kind === kind).map((p) => p.text).join("");
  return { content: pick("content"), reasoning: pick("reasoning") };
}

describe("ThinkTagSplitter", () => {
  it("separates reasoning when tags arrive whole", () => {
    expect(run(["a<think>plan</think>answer"])).toEqual({ content: "aanswer", reasoning: "plan" });
  });

  it("handles tags split across chunks", () => {
    expect(run(["<thi", "nk>pl", "an</th", "ink>ans", "wer"])).toEqual({ content: "answer", reasoning: "plan" });
  });

  it("keeps text that only looks like a tag prefix", () => {
    expect(run(["x < y and a <th", "en b"])).toEqual({ content: "x < y and a <then b", reasoning: "" });
  });
});
