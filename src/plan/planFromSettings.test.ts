import { describe, expect, it } from "vitest";
import { DEFAULT_PLAN_SETTINGS, type PlanSettings } from "../storage/planSettings";
import { dayNumberOf, type DatedHistoryRun } from "./historyFromRuns";
import { hikeHillRuns, needsReplan, sessionPinsAt, stickyAt, planFromSettings, planInputsKey, scheduleFromSettings } from "./planFromSettings";
import { mondayOf } from "./planGenerator";

const today = dayNumberOf("2026-10-21"); // a Wednesday
const history: DatedHistoryRun[] = Array.from({ length: 60 }, (_, i) => {
  const day = today - 120 + 2 * i;
  return { day, date: "", runId: String(i), source: "summary", movingMin: i % 7 === 0 ? 120 : 50, distanceKm: 9, descentM: 150, steepDescentM: 20, climbM: 150, mechanical: 60 };
});
const settings: PlanSettings = {
  ...DEFAULT_PLAN_SETTINGS,
  goalRace: {
    courseId: "c1", name: "Test race", date: "2027-05-29", distanceKm: 50, descentM: 2000, steepDescentM: 500,
    predictedFinishS: 6.1 * 3600, expectedHoursOverride: null,
  },
};
const carbs = { raceGPerH: 90, startGPerH: 60 };

describe("planFromSettings", () => {
  it("says what's missing before it can plan", () => {
    expect(planFromSettings(history, { ...settings, goalRace: null }, today, carbs)).toEqual({ blocker: "noRace" });
    expect(planFromSettings(history, { ...settings, goalRace: { ...settings.goalRace!, predictedFinishS: null } }, today, carbs)).toEqual({ blocker: "noPrediction" });
    expect(planFromSettings([], settings, today, carbs)).toEqual({ blocker: "noHistory" });
  });

  it("plans the current week's runs from today", () => {
    const out = planFromSettings(history, settings, today, carbs);
    if (!("snapshot" in out)) throw new Error("no plan");
    const first = out.snapshot.plan.weeks[0];
    expect(first.start).toBe(mondayOf(today));
    expect(first.sessions.every((s) => s.kind === "strength" || s.day >= today)).toBe(true);
    expect(out.snapshot.generic).toBe(true);
  });

  it("puts moved intervals on their day, flat, from the week they were moved", () => {
    const monday = "2026-11-02";
    const out = planFromSettings(history, { ...settings, sessionMoves: { quality: { [monday]: 2 } }, flatIntervals: { [monday]: true } }, today, carbs);
    if (!("snapshot" in out)) throw new Error("no plan");
    const quality = out.snapshot.plan.weeks.flatMap((w) => w.sessions).filter((s) => s.kind === "quality");
    const before = quality.filter((s) => s.day < dayNumberOf(monday));
    const after = quality.filter((s) => s.day >= dayNumberOf(monday));
    expect(after.length).toBeGreaterThan(3);
    for (const s of after) expect([s.day - mondayOf(s.day), s.flat, s.climbM]).toEqual([2, true, 0]);
    expect(before.some((s) => s.flat)).toBe(false);
  });

  it("plans B races from the settings, and flags one that doesn't fit", () => {
    const bRaces = [
      { id: "b1", name: "Spring race", date: "2027-02-27", expectedHours: 5, distanceKm: 50, descentM: null },
      { id: "b2", name: "Late race", date: "2027-05-22", expectedHours: 3, distanceKm: null, descentM: null },
    ];
    const out = planFromSettings(history, { ...settings, bRaces }, today, carbs);
    if (!("snapshot" in out)) throw new Error("no plan");
    const races = out.snapshot.plan.weeks.flatMap((w) => w.sessions).filter((s) => s.kind === "race");
    expect(races.map((s) => [s.raceName, s.bRace ?? false])).toEqual([["Spring race", true], ["Test race", false]]);
    expect(out.snapshot.plan.raceConflicts?.map((c) => [c.name, c.issue])).toEqual([["Late race", "inGoalTaper"]]);
    expect(planInputsKey({ ...settings, bRaces }, carbs)).not.toBe(planInputsKey(settings, carbs));
  });

  it("turns long-run moves into the generator's map", () => {
    const sched = scheduleFromSettings({ ...settings, longRunMoves: { "2026-10-26": 6 } }, 6);
    expect(sched.longRunWeekdayByWeek?.get(dayNumberOf("2026-10-26"))).toBe(6);
  });
});

describe("hikeHillRuns", () => {
  it("turns Strava hikes into climb-and-descent-only entries", () => {
    const runs = hikeHillRuns({ ...settings, hikeHillsFromStrava: { "7": { date: "2026-10-20", climbM: 600, descentM: 0 } } });
    expect(runs).toEqual([{ day: dayNumberOf("2026-10-20"), movingMin: 0, distanceKm: 0, descentM: 0, steepDescentM: 0, climbM: 600, mechanical: 0 }]);
  });
});

describe("needsReplan", () => {
  const key = planInputsKey(settings, carbs)!;
  const snapshot = { version: 1 as const, generatedOn: today, weekOf: mondayOf(today), inputsKey: key, generic: false, plan: {} as never };

  it("keeps the snapshot through the week, re-plans on Monday or changed inputs", () => {
    expect(needsReplan(snapshot, today + 2, key)).toBe(false);
    expect(needsReplan(snapshot, mondayOf(today) + 7, key)).toBe(true);
    expect(needsReplan(snapshot, today, planInputsKey({ ...settings, longRunMoves: { "2026-10-19": 6 } }, carbs)!)).toBe(true);
    expect(needsReplan(null, today, key)).toBe(true);
  });

  it("waits for Monday on a new prediction, re-plans at once on the athlete's own time", () => {
    const repredicted = { ...settings, goalRace: { ...settings.goalRace!, predictedFinishS: 5 * 3600 } };
    expect(planInputsKey(repredicted, carbs)).toBe(key);
    const own = { ...settings, goalRace: { ...settings.goalRace!, expectedHoursOverride: 7 } };
    expect(needsReplan(snapshot, today, planInputsKey(own, carbs)!)).toBe(true);
  });

  it("re-plans once when a run since the plan went well past its planned descent or climb", () => {
    const easy = { day: today, kind: "easy", descentM: 200, climbM: 200 };
    const made = { ...snapshot, generatedOn: today, plan: { status: "ok", weeks: [{ sessions: [easy] }] } as never };
    const ran = (descentM: number, climbM = descentM) => [{ day: today, movingMin: 60, distanceKm: 10, descentM, steepDescentM: 0, climbM }];
    expect(needsReplan(made, today + 1, key, ran(280))).toBe(false);
    expect(needsReplan(made, today + 1, key, ran(320))).toBe(true);
    expect(needsReplan(made, today + 1, key, ran(200, 400))).toBe(true);
    // Not on the day itself (the generator only reads earlier runs), and
    // not again once re-planned.
    expect(needsReplan(made, today, key, ran(500))).toBe(false);
    expect(needsReplan({ ...made, generatedOn: today + 1 }, today + 1, key, ran(500))).toBe(false);
  });

  it("re-plans the day after the goal race, so its days off show at once", () => {
    const raceWeek = { sessions: [{ day: today + 1, kind: "race" }] };
    const withRace = { ...snapshot, plan: { status: "ok", weeks: [raceWeek] } as never };
    expect(needsReplan(withRace, today + 1, key)).toBe(false);
    expect(needsReplan(withRace, today + 2, key)).toBe(true);
  });
});

describe("session moves", () => {
  it("hold from their week until a later one, null back to automatic", () => {
    const byMonday = { "2026-01-05": 2, "2026-01-19": null };
    expect(stickyAt(byMonday, dayNumberOf("2025-12-29"))).toBeUndefined();
    expect(stickyAt(byMonday, dayNumberOf("2026-01-05"))).toBe(2);
    expect(stickyAt(byMonday, dayNumberOf("2026-01-12"))).toBe(2);
    expect(stickyAt(byMonday, dayNumberOf("2026-01-19"))).toBeNull();
    const settings = { sessionMoves: { quality: byMonday, hike: { "2026-01-12": 4 } } };
    expect(sessionPinsAt(settings, dayNumberOf("2026-01-12"))).toEqual({ quality: 2, hike: 4 });
    expect(sessionPinsAt(settings, dayNumberOf("2026-01-26"))).toEqual({ hike: 4 });
  });
});
