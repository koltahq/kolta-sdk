import { describe, expect, it } from "vitest";
import { resolveText } from "../src/index.js";

describe("resolveText", () => {
  it("returns a plain string as is", () => {
    expect(resolveText("Cally", "en")).toBe("Cally");
  });

  it("picks the locale and falls back to vi", () => {
    const text = { vi: "Trợ lý lịch", en: "Calendar assistant" };
    expect(resolveText(text, "vi")).toBe("Trợ lý lịch");
    expect(resolveText(text, "en")).toBe("Calendar assistant");
    expect(resolveText(text, "en-US")).toBe("Calendar assistant");
    expect(resolveText(text, "fr")).toBe("Trợ lý lịch");
    expect(resolveText({ vi: "Chỉ tiếng Việt" }, "en")).toBe("Chỉ tiếng Việt");
  });
});
