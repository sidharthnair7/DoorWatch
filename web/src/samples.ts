import sampleCases from "./__fixtures__/eval-cases.json";
import type { Case, EvalCase } from "./memory";

/** The 13 labelled test clips as remembered cases, shown when there's no real memory yet. */
export const SAMPLE_CASES: Case[] = (sampleCases as EvalCase[]).map((e) => ({
  id: e.file.replace(/\.(webm|mp4)$/, ""),
  sig: e.sig,
  level: e.verdict.level,
  flaggedBy: e.verdict.flaggedBy ?? null,
  score: e.verdict.score ?? 0,
  signs: e.verdict.signs ?? [],
  label: e.truth === "SUSPICIOUS" ? "REAL" : "FINE",
  startedAt: Date.parse("2026-11-29T20:44:00Z"),
  source: "test",
}));
