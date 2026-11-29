import { describe, expect, it } from "vitest";
import { alertContent } from "./alert";
import type { Verdict } from "./rules";

const v = { reasons: ["tried the door handle", "at night"] } as Verdict;

describe("alertContent", () => {
  it("says why in plain words", () => {
    expect(alertContent(v, null, false).why).toBe("tried the door handle · at night");
  });
  it("while waiting for the cloud, says so", () => {
    expect(alertContent(v, null, false).secondOpinion).toMatch(/Checking/);
  });
  it("cloud unreachable: says the alarm is sounding locally", () => {
    const a = alertContent(v, null, true);
    expect(a.offline).toBe(true);
    expect(a.secondOpinion).toMatch(/No internet/);
  });
  it("cloud agrees: strong title", () => {
    const a = alertContent(v, { verdict: "CONFIRMED", summary: "Tried the handle twice.", report: "" }, true);
    expect(a.title).toMatch(/suspiciously/);
    expect(a.secondOpinion).toContain("Tried the handle twice.");
  });
  it("cloud downgrades: softer title, the family still decides", () => {
    const a = alertContent(v, { verdict: "DOWNGRADED", summary: "Looks like a delivery.", report: "" }, true);
    expect(a.title).toMatch(/probably fine/);
  });
});
