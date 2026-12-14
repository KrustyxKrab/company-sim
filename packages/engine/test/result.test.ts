import { describe, expect, it } from "vitest";
import { ownWords } from "../src/scenario/result.ts";

describe("result", () => {
  it("keeps only a person's own words when they forward or quote the input", () => {
    const input = "Sehr geehrter Herr Nowak, wir sagen Ausfälle von RTG-Kranen aus Vibrations- und Stromdaten voraus. Referenzen aus Rotterdam.";
    const fwd = "Zur Info, eingegangen: Sehr geehrter Herr Nowak, wir sagen Ausfälle von RTG-Kranen aus Vibrations- und Stromdaten voraus. Wer zahlt das?";
    const own = ownWords(fwd, input);
    expect(own).toContain("Wer zahlt das?");
    expect(own).not.toMatch(/Vibrations/);
    expect(ownWords("Was kostet das Budget?", input)).toBe("Was kostet das Budget?");
  });
});
