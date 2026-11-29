/// <reference types="node" />
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { adapt, DEFAULT_CFG, type Adapted } from "./adapt";
import { SIG_FIELDS, type Case, type EvalCase } from "./memory";
import type { SignKind, Verdict } from "./rules";

/**
 * Measures the case memory on the recorded clip test, leave-one-out:
 * each clip is judged with every OTHER non-NORMAL clip in memory, labelled by its known truth
 * (SUSPICIOUS -> REAL, INNOCENT -> FINE). Nothing is trained. This reports what changed; it does not
 * assert an improvement. It asserts only that the safety floors held on every clip.
 * Writes the table to docs/memory-eval.json at the repo root.
 */

const FIXTURE = fileURLToPath(new URL("./__fixtures__/eval-cases.json", import.meta.url));
const OUT = fileURLToPath(new URL("../../docs/memory-eval.json", import.meta.url));
const MIN_CLIPS = 4;
const KINDS: readonly SignKind[] = ["LINGER", "CONTACT", "PERIMETER", "TAKE"];

function load(): EvalCase[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(FIXTURE, "utf8").replace(/^﻿/, ""));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is EvalCase =>
    typeof e === "object" && e !== null &&
    typeof e.file === "string" &&
    (e.truth === "SUSPICIOUS" || e.truth === "INNOCENT") &&
    Array.isArray(e.sig) && e.sig.length === SIG_FIELDS.length &&
    typeof e.verdict === "object" && e.verdict !== null && typeof e.verdict.level === "string");
}

function toVerdict(v: EvalCase["verdict"]): Verdict {
  const kinds = (v.signs ?? []).filter((s): s is SignKind => (KINDS as readonly string[]).includes(s));
  return {
    level: v.level,
    flagged: v.level === "FLAGGED",
    flaggedBy: v.flaggedBy ?? null,
    score: v.score ?? 0,
    signs: kinds.map((kind, i) => ({ kind, at: i, why: kind.toLowerCase() })),
    signsNeeded: 2,
    innocent: [],
    reasons: [...(v.reasons ?? [])],
  };
}

function toMemory(e: EvalCase, now: number): Case {
  return {
    id: e.file.replace(/[^A-Za-z0-9._:-]/g, "_"),
    sig: e.sig,
    level: e.verdict.level,
    flaggedBy: e.verdict.flaggedBy ?? null,
    score: e.verdict.score ?? 0,
    signs: e.verdict.signs ?? [],
    label: e.truth === "SUSPICIOUS" ? "REAL" : "FINE",
    labelledAt: now,
    startedAt: now,
    source: "test",
  };
}

/** The floors adapt() must never break, checked on one clip. Returns the broken ones, if any. */
function brokenFloors(before: Verdict, after: Adapted): string[] {
  const broken: string[] = [];
  const rank = { NORMAL: 0, WATCHING: 1, FLAGGED: 2 } as const;
  if (rank[after.verdict.level] < rank[before.level]) broken.push("level went down");
  if (before.level === "NORMAL" && after.change !== null) broken.push("a NORMAL visit was changed");
  if (after.quiet) {
    if (before.flaggedBy !== "SCORE") broken.push("a flag not from the score went quiet");
    if (before.signs.length >= 2) broken.push("a two-sign visit went quiet");
    if (before.signs.some((s) => s.kind === "CONTACT" || s.kind === "TAKE")) broken.push("a handle/window or package visit went quiet");
    if (after.verdict.level !== "FLAGGED") broken.push("a quiet visit stopped being FLAGGED");
  }
  if (after.change === "ESCALATED" && !(before.level === "WATCHING" && before.signs.length >= 1)) broken.push("escalated without a sign");
  return broken;
}

const clips = load();
const enough = clips.length >= MIN_CLIPS;
const skipNote = `skipped: ${clips.length} clip(s) in src/__fixtures__/eval-cases.json, need at least ${MIN_CLIPS}. ` +
  "Save each clip's signature and verdict from the clip test (toEvalCase in memory.ts) and run again.";
describe("case memory, leave-one-out on the clip test", () => {
  it(enough ? `${clips.length} clips, with and without memory` : skipNote, (ctx) => {
    if (!enough) {
      console.warn(`[memory eval] ${skipNote}`);
      ctx.skip(skipNote);
      return;
    }
    const now = Date.now();
    const rows = clips.map((clip, i) => {
      const memory = clips.filter((other, j) => j !== i && other.verdict.level !== "NORMAL").map((o) => toMemory(o, now));
      const before = toVerdict(clip.verdict);
      const after = adapt(before, clip.sig, memory, DEFAULT_CFG, now);
      return {
        file: clip.file,
        truth: clip.truth,
        before: before.level,
        after: after.verdict.level,
        change: after.change ?? "-",
        quiet: after.quiet,
        neighbours: after.neighbours.map((c) => `${c.id} (${c.label})`).join(", ") || "-",
        memorySize: memory.length,
        broken: brokenFloors(before, after),
      };
    });

    const sus = rows.filter((r) => r.truth === "SUSPICIOUS");
    const inn = rows.filter((r) => r.truth === "INNOCENT");
    const summary = {
      suspicious: sus.length,
      innocent: inn.length,
      without: {
        flaggedOfSuspicious: sus.filter((r) => r.before === "FLAGGED").length,
        falseAlarmsOfInnocent: inn.filter((r) => r.before === "FLAGGED").length,
      },
      with: {
        flaggedOfSuspicious: sus.filter((r) => r.after === "FLAGGED").length,
        flaggedOfSuspiciousQuiet: sus.filter((r) => r.after === "FLAGGED" && r.quiet).length,
        falseAlarmsOfInnocent: inn.filter((r) => r.after === "FLAGGED" && !r.quiet).length,
        quietFlagsOfInnocent: inn.filter((r) => r.after === "FLAGGED" && r.quiet).length,
      },
      escalated: rows.filter((r) => r.change === "ESCALATED").length,
      softened: rows.filter((r) => r.change === "SOFTENED").length,
    };

    console.table(rows.map(({ broken: _b, ...r }) => r));
    console.info(
      `[memory eval] suspicious flagged: ${summary.without.flaggedOfSuspicious}/${sus.length} without memory, ` +
      `${summary.with.flaggedOfSuspicious}/${sus.length} with (${summary.with.flaggedOfSuspiciousQuiet} quiet). ` +
      `Innocent false alarms: ${summary.without.falseAlarmsOfInnocent}/${inn.length} without, ` +
      `${summary.with.falseAlarmsOfInnocent}/${inn.length} with (${summary.with.quietFlagsOfInnocent} more as quiet chimes).`,
    );

    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify({
      when: new Date(now).toISOString(),
      method: "Leave-one-out. Each clip is judged with every other non-NORMAL clip in memory, labelled by its known truth. No model is trained.",
      cfg: DEFAULT_CFG,
      summary,
      rows: rows.map(({ broken: _b, ...r }) => r),
    }, null, 2) + "\n");

    // Only the floors are asserted. Whether memory helped is reported above, not assumed.
    for (const r of rows) expect(r.broken, r.file).toEqual([]);
  });
});
