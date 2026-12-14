import { describe, expect, it } from "vitest";
import {
  restDaysAfter, bRaceWeeks, taperFractions, type BRace,
  carbTargets, generatePlan, hillSprintCount, longestReachedOn, pinRunDays, raceEffortLongRuns, raceEffortShare, mondayOf, STRENGTH_MINUTES, hikePackPct, rampedFocuses, strengthBlockOf, strengthFocuses, recoveryWeeks, slotsForWeek, steadyBlockMinutes, strengthDaysOf, suggestLongRunMaxMinutes, thresholdReps, type HistoryRun, type PlanOptions, type SessionKind, type WeeklySchedule,
} from "./planGenerator";
import { guardBreaches, referenceAt, runReferences } from "./sessionGuard";

const OPTIONS: PlanOptions = { easyDensity: 70, maxDensity: 85, speedKmh: 9.5, maxDescentPerHour: 350, maxSteepDescentPerHour: 120 };
const TODAY = 20000; // a Friday; plans start the next Monday unless includeCurrentWeek

function rng(seed: number) {
  return () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
}

/** `weeks` of history ending the day before TODAY: `perWeek` runs a week of
 * about `minutes`, with a long run of `longMin`, plus an optional race. */
function history(r: () => number, weeks: number, perWeek: number, minutes: number, longMin: number, raceDaysAgo?: number, raceMin = 400): HistoryRun[] {
  const out: HistoryRun[] = [];
  for (let d = TODAY - 7 * weeks; d < TODAY; d++) {
    const dow = (d - (TODAY - 7 * weeks)) % 7;
    const run = dow === 5 ? longMin : dow < perWeek ? minutes * (0.8 + 0.4 * r()) : 0;
    if (!run) continue;
    out.push({ day: d, movingMin: run, distanceKm: (run / 60) * 9.5, descentM: (run / 60) * 150, steepDescentM: (run / 60) * 40, climbM: (run / 60) * 150, mechanical: (run / 60) * 70 });
  }
  if (raceDaysAgo !== undefined) {
    const h = raceMin / 60;
    out.push({ day: TODAY - raceDaysAgo, movingMin: raceMin, distanceKm: h * 8, descentM: h * 300, steepDescentM: h * 80, climbM: h * 300, mechanical: h * 75 });
  }
  return out.sort((a, b) => a.day - b.day);
}

function randomCase(seed: number) {
  const r = rng(seed);
  const weeklyMinutes = 120 + Math.floor(360 * r());
  const schedule: WeeklySchedule = {
    weeklyMinutes, longRunWeekday: Math.floor(7 * r()), longRunMaxMinutes: 60 + Math.floor(240 * r()),
    longRunWeekEvery: r() < 0.5 ? 1 : 2, runsPerWeek: 2 + Math.floor(4 * r()),
  };
  const hist = history(r, 10 + Math.floor(20 * r()), 1 + Math.floor(4 * r()), 30 + 30 * r(), 60 + 90 * r(), r() < 0.5 ? Math.floor(5 + 30 * r()) : undefined);
  const race = { name: "test", day: TODAY + 30 + Math.floor(200 * r()), expectedHours: 1 + 10 * r() };
  // Move the long run in one random week.
  schedule.longRunWeekdayByWeek = new Map([[TODAY - ((((TODAY + 3) % 7) + 7) % 7) + 7 * (2 + Math.floor(6 * r())), Math.floor(7 * r())]]);
  // And the intervals and hill sprints to days of the athlete's own.
  const pins = { quality: Math.floor(7 * r()), hillSprints: Math.floor(7 * r()) };
  schedule.sessionDaysFor = () => pins;
  // Half the cases have a B race somewhere before the goal race.
  const bRaces: BRace[] = r() < 0.5 ? [{ name: "b", day: TODAY + Math.floor((race.day - TODAY) * r()), expectedHours: 1 + 6 * r() }] : [];
  return { schedule, hist, race, bRaces };
}

describe("generatePlan invariants (random cases)", () => {
  for (let seed = 1; seed <= 40; seed++) {
    it(`case ${seed}: budget, slots, guards, taper`, () => {
      const { schedule, hist, race, bRaces } = randomCase(seed);
      const plan = generatePlan(hist, schedule, race, TODAY, { ...OPTIONS, bRaces });
      for (const w of plan.weeks) {
        expect(w.plannedMinutes).toBeLessThanOrEqual(schedule.weeklyMinutes + 1e-6);
        const runs = w.sessions.filter((s) => s.kind !== "race" && s.kind !== "strength");
        expect(new Set(runs.map((s) => s.day)).size).toBe(runs.length); // one run a day
        for (const s of runs) expect(s.minutes).toBeLessThanOrEqual((s.kind === "long" ? schedule.longRunMaxMinutes : 75) + 1e-6);
        const longDay = schedule.longRunWeekdayByWeek?.get(w.start) ?? schedule.longRunWeekday;
        for (const s of runs.filter((x) => x.kind === "long")) expect(s.day - w.start).toBe(longDay);
      }
      // Every planned run within the guard of everything before it.
      const { isRace } = runReferences(hist);
      const before = hist.filter((_, i) => !isRace[i]);
      const planned = plan.weeks
        .flatMap((w) => w.sessions.filter((s) => s.kind !== "race" && s.kind !== "strength"))
        .map((s) => ({ day: s.day, movingMin: s.minutes, distanceKm: s.distanceKm, descentM: s.descentM, steepDescentM: s.steepDescentM, climbM: s.climbM }));
      planned.forEach((s, i) => {
        const ref = referenceAt([...before, ...planned.slice(0, i)], s.day);
        expect(guardBreaches(s, ref)).toEqual([]);
      });
      // At most one quality session a week, never the day after a long run
      // unless the athlete pinned it there.
      const all = plan.weeks.flatMap((w) => w.sessions);
      const longDays = new Set(all.filter((x) => x.kind === "long").map((x) => x.day));
      for (const w of plan.weeks) expect(w.sessions.filter((x) => x.kind === "quality").length).toBeLessThanOrEqual(1);
      const pinnedQuality = schedule.sessionDaysFor?.(0).quality;
      for (const q of all.filter((x) => x.kind === "quality" && x.day - mondayOf(x.day) !== pinnedQuality)) expect(longDays.has(q.day - 1)).toBe(false);
      // Strength by phase (two in build weeks, one in lighter weeks, none
      // in race week or right after a race), outside the budget, never on
      // or the day before a long run, each with a focus.
      const expected: Record<string, number> = { race: 0, recovery: 0, taper: 1, maintenance: 1, deload: 1, base: 2, specific: 2 };
      for (const w of plan.weeks) {
        const strength = w.sessions.filter((x) => x.kind === "strength");
        expect(strength.length).toBe(expected[w.phase]);
        for (const x of strength) expect(longDays.has(x.day) || longDays.has(x.day + 1)).toBe(false);
        for (const x of strength) expect(x.strengthFocus).toBeDefined();
        // At most one hike, and never alongside the gym endurance circuit.
        const hikes = w.sessions.filter((x) => x.kind === "hike");
        expect(hikes.length).toBeLessThanOrEqual(1);
        if (hikes.length) expect(strength.some((x) => x.strengthFocus === "circuit")).toBe(false);
      }
      // Taper and race week lighter than the last build week.
      const lastBuild = [...plan.weeks].reverse().find((w) => w.phase === "base" || w.phase === "specific");
      for (const w of plan.weeks.filter((x) => x.phase === "taper" || x.phase === "race")) {
        if (lastBuild) expect(w.plannedMechanical).toBeLessThan(lastBuild.plannedMechanical + 1e-6);
      }
    });
  }
});

describe("B races", () => {
  const first = mondayOf(TODAY) + 7;
  const b = (week: number, hours: number, name = "b"): BRace => ({ name, day: first + 7 * week + 5, expectedHours: hours });

  it("taper by the race's length, then recover by it", () => {
    const goal = first + 7 * 30 + 5;
    const { weeks, conflicts } = bRaceWeeks([b(12, 5)], first, goal, 2, TODAY);
    expect(conflicts).toEqual([]);
    const at = (w: number) => weeks.get(first + 7 * w);
    expect([10, 11, 12, 13, 14, 15].map((w) => at(w)?.phase)).toEqual([undefined, "taper", "race", "recovery", "maintenance", undefined]);
    expect([at(11)!.fraction, at(12)!.fraction]).toEqual(taperFractions(5));
    // A short race: race week only, one easy week after.
    const short = bRaceWeeks([b(12, 2)], first, goal, 2, TODAY).weeks;
    expect([11, 12, 13, 14].map((w) => short.get(first + 7 * w)?.phase)).toEqual([undefined, "race", "recovery", undefined]);
  });

  it("warns when a B race doesn't fit around the goal race or another B race", () => {
    const goal = first + 7 * 20 + 5; // taper from week 19
    const issues = (races: BRace[]) => bRaceWeeks(races, first, goal, 2, TODAY).conflicts.map((c) => c.issue);
    expect(issues([b(19, 5)])).toEqual(["inGoalTaper"]);
    expect(issues([b(22, 5)])).toEqual(["afterGoal"]);
    expect(issues([b(17, 5)])).toEqual(["intoGoalTaper"]);
    expect(issues([b(14, 5)])).toEqual(["littleBuild"]);
    expect(issues([b(10, 5)])).toEqual([]);
    expect(issues([b(4, 5, "one"), b(6, 5, "two")])).toEqual(["overlap"]);
    // The goal race's taper wins: nothing of the B race's set in it.
    const { weeks } = bRaceWeeks([b(17, 5)], first, goal, 2, TODAY);
    expect(weeks.has(first + 7 * 19)).toBe(false);
    expect(weeks.get(first + 7 * 18)?.phase).toBe("recovery");
  });

  it("plans a B race in the build: taper, race, days off, recovery, then building again", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 240 };
    const hist = history(rng(8), 20, 3, 45, 140);
    const race = { name: "goal", day: first + 7 * 24 + 5, expectedHours: 12, distanceKm: 100, descentM: 4000 };
    const bRace = b(10, 5, "tune-up");
    const plain = generatePlan(hist, schedule, race, TODAY, OPTIONS);
    const plan = generatePlan(hist, schedule, race, TODAY, { ...OPTIONS, bRaces: [bRace] });
    expect(plan.raceConflicts).toBeUndefined();
    // Unchanged before its taper, and the goal race's taper the same.
    expect(plan.weeks.slice(0, 9)).toEqual(plain.weeks.slice(0, 9));
    expect(plan.weeks.slice(-2).map((w) => w.phase)).toEqual(plain.weeks.slice(-2).map((w) => w.phase));
    expect(plan.weeks.slice(9, 13).map((w) => w.phase)).toEqual(["taper", "race", "recovery", "maintenance"]);
    const raceWeek = plan.weeks[10];
    const raceSession = raceWeek.sessions.find((x) => x.kind === "race")!;
    expect([raceSession.day, raceSession.raceName, raceSession.minutes]).toEqual([bRace.day, "tune-up", 300]);
    // No running the day before the race or after it that week; days off after.
    expect(raceWeek.sessions.filter((x) => x.kind !== "race" && x.day >= bRace.day - 1)).toEqual([]);
    expect(plan.weeks[11].restUntil).toBe(bRace.day + 1 + restDaysAfter(300));
    // The race week's days off are after the race, not before it.
    expect(raceWeek.restFrom).toBe(bRace.day + 1);
    expect(plan.weeks[9].restFrom).toBeUndefined();
    expect(plan.weeks[11].sessions.some((x) => x.day < bRace.day + 1 + restDaysAfter(300))).toBe(false);
    expect(plan.weeks.slice(13, 16).some((w) => w.phase === "base" || w.phase === "specific")).toBe(true);
    // Long runs before it keep the goal race's effort.
    const longs = (p: typeof plan) => p.weeks.slice(0, 9).flatMap((w) => w.sessions.filter((x) => x.kind === "long").map((x) => x.raceEffort));
    expect(longs(plan)).toEqual(longs(plain));
  });

  it("doesn't let a B race raise the run limits after it", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 240 };
    const hist = history(rng(8), 20, 3, 45, 140);
    const race = { name: "goal", day: first + 7 * 24 + 5, expectedHours: 12 };
    const long = generatePlan(hist, schedule, race, TODAY, { ...OPTIONS, bRaces: [b(10, 8)] });
    // Run limits after it grow from the runs, not the race.
    const allowances = long.weeks.slice(11).flatMap((w) => w.sessions.filter((x) => x.allowance).map((x) => x.allowance!.movingMin));
    expect(Math.max(...allowances)).toBeLessThanOrEqual(1.1 * schedule.longRunMaxMinutes + 1e-6);
  });

  it("gives a past B race not yet synced its days off", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 240 };
    const hist = history(rng(8), 20, 3, 45, 140);
    const race = { name: "goal", day: TODAY + 150, expectedHours: 12 };
    const plan = generatePlan(hist, schedule, race, TODAY + 1, { ...OPTIONS, includeCurrentWeek: true, bRaces: [{ name: "b", day: TODAY, expectedHours: 5 }] });
    expect(plan.weeks[0].restUntil).toBe(TODAY + 1 + restDaysAfter(300));
    expect(plan.weeks[1].phase).toBe("recovery");
  });
});

describe("strength blocks", () => {
  it("moves from heavy to leg endurance as the race nears", () => {
    expect(strengthBlockOf(30)).toBe("heavy");
    expect(strengthBlockOf(13)).toBe("heavy");
    expect(strengthBlockOf(12)).toBe("me");
    expect(strengthBlockOf(1)).toBe("me");
  });

  it("grows the hike's pack from 5% to at most 10% of body weight", () => {
    expect(hikePackPct(12)).toBe(5);
    expect(hikePackPct(10)).toBe(6);
    expect(hikePackPct(2)).toBe(10);
    expect(hikePackPct(0)).toBe(10);
  });

  it("picks each session's focus by phase and block", () => {
    expect(strengthFocuses("base", "heavy", 2, false)).toEqual(["heavy", "heavyJumps"]);
    expect(strengthFocuses("specific", "me", 2, true)).toEqual(["maintenance", "power"]);
    expect(strengthFocuses("specific", "me", 2, false)).toEqual(["circuit", "maintenance"]);
    expect(strengthFocuses("base", "heavy", 3, false)).toEqual(["heavy", "heavyJumps", "heavy"]);
    expect(strengthFocuses("deload", "heavy", 2, false)).toEqual(["deload"]);
    expect(strengthFocuses("taper", "me", 2, false)).toEqual(["sharpen"]);
    expect(strengthFocuses("race", "me", 2, false)).toEqual([]);
    expect(strengthFocuses("recovery", "heavy", 2, false)).toEqual([]);
  });

  it("ramps to heavy over six weeks from the start, leaving jumps and the circuit alone", () => {
    expect(rampedFocuses(["heavy", "heavyJumps"], 0)).toEqual(["general", "general"]);
    expect(rampedFocuses(["heavy", "heavyJumps"], 3)).toEqual(["build", "build"]);
    expect(rampedFocuses(["maintenance", "power"], 5)).toEqual(["nearHeavy", "power"]);
    expect(rampedFocuses(["deload"], 1)).toEqual(["general"]);
    expect(rampedFocuses(["sharpen"], 0)).toEqual(["sharpen"]);
    expect(rampedFocuses(["heavy", "heavyJumps"], 6)).toEqual(["heavy", "heavyJumps"]);
    expect(strengthFocuses("taper", "me", 0, false)).toEqual([]);
  });
});

describe("strength and hikes through a long plan", () => {
  // Synthetic athlete: 5 runs a week, Saturday long run, race 30 weeks out.
  const schedule: WeeklySchedule = { weeklyMinutes: 420, longRunWeekday: 5, longRunMaxMinutes: 180, runsPerWeek: 5 };
  const r = rng(7);
  const hist = history(r, 12, 5, 50, 120);
  const raceDay = TODAY + 7 * 30;
  const plan = generatePlan(hist, schedule, { name: "test", day: raceDay, expectedHours: 10 }, TODAY, OPTIONS);
  const weeksToRace = (w: { start: number }) => (mondayOf(raceDay) - w.start) / 7;

  it("hikes only in build weeks of the last 12 before the race, pack growing", () => {
    const hikes = plan.weeks.flatMap((w) => w.sessions.filter((s) => s.kind === "hike").map((s) => ({ w, s })));
    expect(hikes.length).toBeGreaterThan(3);
    for (const { w, s } of hikes) {
      expect(weeksToRace(w)).toBeLessThanOrEqual(12);
      expect(["base", "specific"]).toContain(w.phase);
      expect(s.packPct).toBe(hikePackPct(weeksToRace(w)));
    }
  });

  it("ramps up over the first six weeks, then heavy until the last 12", () => {
    const focusesOf = (pred: (w: { start: number }) => boolean) =>
      new Set(plan.weeks.filter((w) => (w.phase === "base" || w.phase === "specific") && pred(w)).flatMap((w) => w.sessions.map((s) => s.strengthFocus).filter(Boolean)));
    const first = plan.weeks[0].start;
    expect(focusesOf((w) => w.start < first + 14)).toEqual(new Set(["general"]));
    expect(focusesOf((w) => w.start >= first + 14 && w.start < first + 28)).toEqual(new Set(["build"]));
    expect(focusesOf((w) => w.start >= first + 28 && w.start < first + 42)).toEqual(new Set(["nearHeavy"]));
    expect(focusesOf((w) => w.start >= first + 42 && weeksToRace(w) > 12)).toEqual(new Set(["heavy", "heavyJumps"]));
  });

  it("the ramp starts from the athlete's level, not the plan's first week", () => {
    const later = generatePlan(hist, schedule, { name: "test", day: raceDay, expectedHours: 10 }, TODAY, { ...OPTIONS, strengthLevel: 3.5 });
    const focus = later.weeks[0].sessions.find((s) => s.kind === "strength")!.strengthFocus;
    expect(focus).toBe("build");
  });

  it("each strength session lasts its focus's minutes", () => {
    for (const x of plan.weeks.flatMap((w) => w.sessions.filter((s) => s.kind === "strength"))) expect(x.minutes).toBe(STRENGTH_MINUTES[x.strengthFocus!]);
  });

  it("strength counted in the budget keeps every week within it", () => {
    const inBudget = generatePlan(hist, schedule, { name: "test", day: raceDay, expectedHours: 10 }, TODAY, { ...OPTIONS, strengthCountsInBudget: true });
    for (const w of inBudget.weeks) expect(w.plannedMinutes).toBeLessThanOrEqual(schedule.weeklyMinutes + 1e-6);
    expect(inBudget.weeks.some((w) => w.sessions.some((s) => s.kind === "strength" && s.minutes >= 40))).toBe(true);
  });

  it("the taper's one session is the earliest strength day of that week", () => {
    const taper = plan.weeks.find((w) => w.phase === "taper")!;
    const strength = taper.sessions.filter((s) => s.kind === "strength");
    expect(strength).toHaveLength(1);
    expect(strength[0].strengthFocus).toBe("sharpen");
    expect(strength[0].day - taper.start).toBeLessThanOrEqual(1);
  });

  it("no quality session the day after strength when another day is free", () => {
    for (const w of plan.weeks) {
      const q = w.sessions.find((s) => s.kind === "quality");
      if (!q) continue;
      const afterStrength = new Set(w.sessions.filter((s) => s.kind === "strength").map((s) => s.day + 1));
      if (!afterStrength.has(q.day)) continue;
      const longDay = w.sessions.find((s) => s.kind === "long")?.day;
      const alternatives = w.sessions.filter((s) => (s.kind === "easy" || s.kind === "descent" || s.kind === "hike") && !afterStrength.has(s.day) && s.day !== (longDay ?? -9) + 1);
      expect(alternatives).toEqual([]);
    }
  });
});

describe("strengthDaysOf", () => {
  it("spreads sessions and avoids the long run and the day before it", () => {
    expect(strengthDaysOf([{ weekday: 5, minutes: 150 }], 5, 2, false)).toEqual([0, 3]);
    expect(strengthDaysOf([{ weekday: 1, minutes: 50 }, { weekday: 3, minutes: 50 }, { weekday: 5, minutes: 150 }], 5, 2, false)).toEqual([1, 3]);
    // Inside the budget only slot days qualify.
    expect(strengthDaysOf([{ weekday: 1, minutes: 50 }, { weekday: 5, minutes: 150 }], 5, 2, true)).toEqual([1]);
  });
});

describe("current week and past races", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 180 };
  // TODAY (day 20000) is a Friday; its Monday is 19996.
  const hist = history(rng(10), 12, 3, 45, 100).filter((r) => r.day < TODAY);

  it("plans the rest of this week from today, net of what's been run since Monday", () => {
    const plan = generatePlan(hist, schedule, { name: "r", day: TODAY + 120, expectedHours: 6 }, TODAY, { ...OPTIONS, includeCurrentWeek: true });
    const first = plan.weeks[0];
    expect(first.start).toBe(19996);
    for (const x of first.sessions) if (x.kind !== "strength") expect(x.day).toBeGreaterThanOrEqual(TODAY);
    const done = hist.filter((r) => r.day >= 19996).reduce((a, r) => a + r.movingMin, 0);
    expect(first.plannedMinutes).toBeLessThanOrEqual(300 - done + 1e-6);
  });

  it("counts this week's descent and climb so far against the rest of the week", () => {
    const race = { name: "r", day: TODAY + 120, expectedHours: 6 };
    const rest = (h: HistoryRun[]) => {
      const runs = generatePlan(h, schedule, race, TODAY, { ...OPTIONS, includeCurrentWeek: true }).weeks[0].sessions.filter((x) => x.kind !== "strength");
      return { descent: runs.reduce((a, x) => a + x.descentM, 0), climb: runs.reduce((a, x) => a + x.climbM, 0) };
    };
    // A short, very hilly Monday run (19996), well past any weekly cap.
    const hilly = [...hist.filter((r) => r.day < 19996), { day: 19996, movingMin: 50, distanceKm: 7, descentM: 3000, steepDescentM: 900, climbM: 3000, mechanical: 60 }];
    const flat = [...hist.filter((r) => r.day < 19996), { day: 19996, movingMin: 50, distanceKm: 7, descentM: 0, steepDescentM: 0, climbM: 0, mechanical: 60 }];
    expect(rest(flat).descent).toBeGreaterThan(0);
    expect(rest(hilly)).toEqual({ descent: 0, climb: 0 });
  });

  it("doesn't plan this week's uphill intervals again once they're run", () => {
    const race = { name: "r", day: TODAY + 120, expectedHours: 6 };
    // Re-planned on Tuesday (19997), with runs on the days ahead.
    const kinds = (doneThisWeek: SessionKind[]) =>
      generatePlan(hist.filter((r) => r.day < 19997), schedule, race, 19997, { ...OPTIONS, includeCurrentWeek: true, doneThisWeek })
        .weeks.slice(0, 2).map((w) => w.sessions.map((x) => x.kind));
    const [thisWeek, nextWeek] = kinds(["quality"]);
    expect(kinds([])[0]).toContain("quality");
    expect(thisWeek).not.toContain("quality");
    expect(thisWeek.filter((k) => k !== "strength").length).toBe(kinds([])[0].filter((k) => k !== "strength").length);
    expect(nextWeek).toContain("quality");
  });

  it("puts hill sprints on one easy run in each base week, none outside base", () => {
    const race = { name: "r", day: TODAY + 200, expectedHours: 6 };
    const plan = generatePlan(hist, { ...schedule, runsPerWeek: 5, weeklyMinutes: 360 }, race, TODAY, { ...OPTIONS, weeksSinceStart: 3 });
    const base = plan.weeks.filter((w) => w.phase === "base");
    expect(base.length).toBeGreaterThan(0);
    for (const w of plan.weeks) {
      const sprints = w.sessions.filter((x) => x.hillSprints);
      if (w.phase !== "base") expect(sprints).toEqual([]);
      else if (w.sessions.some((x) => x.kind === "easy" && x.minutes >= 30)) {
        expect(sprints).toHaveLength(1);
        expect(sprints[0].kind).toBe("easy");
      }
    }
    expect(base[0].sessions.find((x) => x.hillSprints)?.hillSprints).toBe(hillSprintCount(3 + plan.weeks.indexOf(base[0])));
  });

  it("builds the hill sprints from four to eight, one more every two weeks", () => {
    expect([0, 1, 2, 3, 7, 8, 30].map(hillSprintCount)).toEqual([4, 4, 5, 5, 7, 8, 8]);
  });

  it("swaps a pinned day in for the nearest run day, first in line", () => {
    // Long run Saturday; runs Tue, Thu, Sun.
    expect(pinRunDays([1, 3, 6], 5, { quality: 2 })).toEqual([2, 1, 6]);
    expect(pinRunDays([1, 3, 6], 5, { quality: 3 })).toEqual([3, 1, 6]);
    expect(pinRunDays([1, 3, 6], 5, { quality: 5 })).toEqual([1, 3, 6]);
    expect(pinRunDays([1, 3, 6], 5, { quality: 2, hike: 0 })).toEqual([2, 0, 6]);
  });

  it("puts pinned intervals on their day every week, the week's runs otherwise the same", () => {
    const race = { name: "r", day: TODAY + 150, expectedHours: 6 };
    const plain = generatePlan(hist, schedule, race, TODAY, OPTIONS);
    const pinned = generatePlan(hist, { ...schedule, sessionDaysFor: () => ({ quality: 2 }) }, race, TODAY, OPTIONS);
    const withQuality = pinned.weeks.filter((w) => w.sessions.some((x) => x.kind === "quality"));
    expect(withQuality.length).toBeGreaterThan(3);
    for (const w of withQuality) expect(w.sessions.find((x) => x.kind === "quality")!.day - w.start).toBe(2);
    const runs = (p: typeof plain) => p.weeks.map((w) => w.sessions.filter((x) => x.kind !== "strength").length);
    expect(runs(pinned)).toEqual(runs(plain));
  });

  it("keeps a pin in a light week and ignores one on the long-run day", () => {
    const race = { name: "r", day: TODAY + 150, expectedHours: 6 };
    const light = generatePlan(hist, { ...schedule, weeklyMinutes: 150, runsPerWeek: 5, sessionDaysFor: () => ({ quality: 1 }) }, race, TODAY, OPTIONS);
    for (const w of light.weeks) {
      const q = w.sessions.find((x) => x.kind === "quality");
      if (q) expect(q.day - w.start).toBe(1);
    }
    const onLong = generatePlan(hist, { ...schedule, sessionDaysFor: () => ({ quality: 5 }) }, race, TODAY, OPTIONS);
    const builds = onLong.weeks.filter((w) => w.phase === "base");
    for (const w of builds) {
      const q = w.sessions.find((x) => x.kind === "quality")!;
      expect(q.day - w.start).not.toBe(5);
    }
  });

  it("re-planned after a pinned day, doesn't bring back the run day it replaced", () => {
    const race = { name: "r", day: TODAY + 120, expectedHours: 6 };
    // Pinned to Wednesday (19998); re-planned Thursday (19999), Tue and Wed run.
    const short = { movingMin: 30, distanceKm: 5, descentM: 50, steepDescentM: 0, climbM: 50, mechanical: 35 };
    const ran = [...hist.filter((r) => r.day < 19997), { ...short, day: 19997 }, { ...short, day: 19998 }];
    const plan = generatePlan(ran, { ...schedule, sessionDaysFor: () => ({ quality: 2 }) }, race, 19999, { ...OPTIONS, includeCurrentWeek: true, doneThisWeek: ["quality"] });
    const runDays = plan.weeks[0].sessions.filter((x) => x.kind !== "strength").map((x) => x.day - 19996);
    expect(runDays).toContain(5);
    expect(runDays).not.toContain(3);
    // Unpinned, Thursday is a run day.
    const unpinned = generatePlan(ran, schedule, race, 19999, { ...OPTIONS, includeCurrentWeek: true, doneThisWeek: ["quality"] });
    expect(unpinned.weeks[0].sessions.some((x) => x.day === 19999 && x.kind !== "strength")).toBe(true);
  });

  it("gives flat intervals no hills and leaves the week's hills to the other runs", () => {
    const race = { name: "r", day: TODAY + 150, expectedHours: 6 };
    const hilly = generatePlan(hist, schedule, race, TODAY, OPTIONS);
    const flat = generatePlan(hist, { ...schedule, flatIntervalsFor: () => true }, race, TODAY, OPTIONS);
    const qs = flat.weeks.flatMap((w) => w.sessions).filter((x) => x.kind === "quality");
    expect(qs.length).toBeGreaterThan(0);
    for (const q of qs) expect([q.flat, q.climbM, q.descentM, q.steepDescentM]).toEqual([true, 0, 0, 0]);
    expect(hilly.weeks.flatMap((w) => w.sessions).some((x) => x.kind === "quality" && x.climbM > 0)).toBe(true);
    const otherClimb = (p: typeof flat) => p.weeks[0].sessions.filter((x) => x.kind !== "quality").reduce((a, x) => a + x.climbM, 0);
    expect(otherClimb(flat)).toBeGreaterThanOrEqual(otherClimb(hilly));
  });

  it("keeps this week's strength days when re-planned mid-week", () => {
    const race = { name: "r", day: TODAY + 120, expectedHours: 6 };
    const strengthDays = (today: number) =>
      generatePlan(hist.filter((r) => r.day < today), schedule, race, today, { ...OPTIONS, strengthSessions: 2, includeCurrentWeek: true })
        .weeks[0].sessions.filter((x) => x.kind === "strength").map((x) => x.day);
    const fromMonday = strengthDays(19996);
    expect(fromMonday.some((d) => d < TODAY)).toBe(true);
    expect(strengthDays(TODAY)).toEqual(fromMonday);
  });

  it("returns an empty plan for a race already run, and attaches allowances", () => {
    expect(generatePlan(hist, schedule, { name: "r", day: TODAY - 60, expectedHours: 6 }, TODAY, OPTIONS).status).toBe("racePast");
    const plan = generatePlan(hist, schedule, { name: "r", day: TODAY + 120, expectedHours: 6 }, TODAY, OPTIONS);
    const long = plan.weeks.flatMap((w) => w.sessions).find((x) => x.kind === "long")!;
    expect(long.allowance!.movingMin).toBeGreaterThanOrEqual(long.minutes);
    expect(long.allowance!.distanceKm).toBeGreaterThanOrEqual(long.distanceKm);
  });
});

describe("climb", () => {
  it("grows each week's climb at most 10% and keeps each run's climb within its descent and allowance", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 360, longRunWeekday: 5, longRunMaxMinutes: 180 };
    // Hillier going up than down per hour on past runs; the plan pairs them.
    const hist = history(rng(4), 12, 4, 50, 120).map((r) => ({ ...r, climbM: r.descentM * 0.5 }));
    const plan = generatePlan(hist, schedule, { name: "r", day: TODAY + 150, expectedHours: 6 }, TODAY, OPTIONS);
    // After a lighter week, back to the last build week's level at most.
    let last: number | null = null;
    let lastBuild = 0;
    for (const w of plan.weeks) {
      const runs = w.sessions.filter((x) => x.kind !== "race" && x.kind !== "strength");
      for (const r of runs) {
        if (r.kind !== "hike") expect(r.climbM).toBe(r.descentM);
        expect(r.climbM).toBeLessThanOrEqual(r.allowance!.climbM + 1e-6);
      }
      const climb = runs.reduce((a, r) => a + r.climbM, 0);
      if (last !== null && last > 0 && w.phase !== "recovery") expect(climb).toBeLessThanOrEqual(Math.max(1.1 * Math.max(last, runs[0]?.allowance?.climbM ?? 0), lastBuild) + 1e-6);
      last = climb;
      if (w.phase === "base" || w.phase === "specific") lastBuild = climb;
    }
    expect(plan.weeks.some((w) => w.sessions.some((x) => x.climbM > 0))).toBe(true);
  });
});

describe("weighted hikes", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 360, runsPerWeek: 5, longRunWeekday: 5, longRunMaxMinutes: 180 };
  const race = { name: "r", day: TODAY + 60, expectedHours: 6 };

  it("plan climb first, within the run's allowance, and leave the long run its hills", () => {
    const plan = generatePlan(history(rng(8), 12, 5, 50, 120), schedule, race, TODAY, OPTIONS);
    const weeks = plan.weeks.filter((w) => w.sessions.some((x) => x.kind === "hike"));
    expect(weeks.length).toBeGreaterThan(0);
    for (const w of weeks) {
      const hike = w.sessions.find((x) => x.kind === "hike")!;
      const easy = w.sessions.filter((x) => x.kind === "easy");
      expect(hike.climbM).toBeGreaterThan(0);
      expect(hike.climbM).toBeLessThanOrEqual(hike.allowance!.climbM + 1e-6);
      expect(hike.descentM).toBeLessThanOrEqual(hike.climbM + 1e-6);
      for (const e of easy) expect(hike.climbM / hike.minutes).toBeGreaterThanOrEqual(e.climbM / e.minutes - 1e-9);
      const long = w.sessions.find((x) => x.kind === "long");
      if (long && w.phase !== "taper") expect(long.climbM).toBeGreaterThan(0);
    }
  });

  it("counts a Strava hike's climb (no time, no load) against the week", () => {
    const hist = history(rng(8), 12, 5, 50, 120).filter((r) => r.day < 19996);
    const opts = { ...OPTIONS, includeCurrentWeek: true };
    const climbOf = (h: HistoryRun[]) =>
      generatePlan(h, schedule, race, TODAY, opts).weeks[0].sessions.reduce((a, x) => a + x.climbM, 0);
    const hike = { day: 19996, movingMin: 0, distanceKm: 0, descentM: 2500, steepDescentM: 0, climbM: 2500, mechanical: 0 };
    expect(climbOf(hist)).toBeGreaterThan(0);
    expect(climbOf([...hist, hike])).toBe(0);
  });
});

describe("overshooting the hills", () => {
  it("doesn't raise later limits: a 3000 m descent run of normal length counts only to its allowance", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 360, longRunWeekday: 5, longRunMaxMinutes: 180 };
    const base = history(rng(6), 12, 4, 50, 120);
    const spike = [...base, { day: TODAY - 10, movingMin: 60, distanceKm: 9, descentM: 3000, steepDescentM: 900, climbM: 3000, mechanical: 70 }].sort((a, b) => a.day - b.day);
    const race = { name: "r", day: TODAY + 150, expectedHours: 6 };
    const [calm, hilly] = [base, spike].map((h) => generatePlan(h, schedule, race, TODAY, OPTIONS));
    const week = (p: typeof calm, q: "descentM" | "climbM") => p.weeks[0].sessions.reduce((a, x) => a + x[q], 0);
    const firstAllow = (p: typeof calm) => p.weeks[0].sessions.find((x) => x.allowance)!.allowance!;
    for (const q of ["descentM", "climbM"] as const) {
      expect(firstAllow(hilly)[q]).toBeLessThanOrEqual(1.1 * firstAllow(calm)[q] + 1e-6);
      expect(week(hilly, q)).toBeLessThanOrEqual(1.1 * 1.1 * Math.max(week(calm, q), firstAllow(calm)[q]) + 1e-6);
    }
  });
});

describe("after a race", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 180 };
  // TODAY (day 20000) is a Friday; its Monday is 19996.
  const hist = history(rng(10), 12, 3, 45, 100).filter((r) => r.day < TODAY);
  const opts = { ...OPTIONS, strengthSessions: 2, includeCurrentWeek: true };

  it("scales the days off with the race's length", () => {
    expect([60, 180, 360, 900].map(restDaysAfter)).toEqual([0, 3, 5, 7]);
  });

  it("plans the goal race's recovery once it's run: days off, then easy weeks, nothing on the days off", () => {
    // A 6 h race yesterday that hasn't synced: recovered from its expected time.
    const plan = generatePlan(hist, schedule, { name: "r", day: TODAY - 1, expectedHours: 6 }, TODAY, opts);
    expect(plan.status).toBe("recovering");
    expect(plan.weeks.map((w) => w.phase)).toEqual(["recovery", "recovery", "maintenance"]);
    const restUntil = TODAY - 1 + 1 + restDaysAfter(360);
    expect(plan.weeks[0].restUntil).toBe(restUntil);
    expect(plan.weeks[1].restUntil).toBe(restUntil);
    expect(plan.weeks[2].restUntil).toBeUndefined();
    const all = plan.weeks.flatMap((w) => w.sessions);
    for (const x of all) expect(x.day).toBeGreaterThanOrEqual(restUntil);
    expect(all.some((x) => x.kind === "strength")).toBe(true);
    expect(all.some((x) => x.kind === "quality" || x.kind === "descent" || x.kind === "hike")).toBe(false);
  });

  it("counts a confirmed race whatever its size", () => {
    const race = { name: "r", day: TODAY + 120, expectedHours: 6 };
    const last = hist.filter((r) => r.movingMin >= 90).at(-1)!;
    expect(generatePlan(hist, schedule, race, TODAY, opts).weeks[0].phase).not.toBe("recovery");
    const plan = generatePlan(hist, schedule, race, TODAY, { ...opts, raceDays: [last.day] });
    expect(plan.weeks[0].phase).toBe("recovery");
    for (const x of plan.weeks[0].sessions) expect(x.day).toBeGreaterThanOrEqual(last.day + 1 + restDaysAfter(last.movingMin));
  });
});

describe("carbs", () => {
  it("steps up from the demonstrated intake to the race target and holds", () => {
    expect(carbTargets(5, { raceGPerH: 70, startGPerH: 55 })).toEqual([55, 60, 65, 70, 70]);
    expect(carbTargets(2, { raceGPerH: 40, startGPerH: 60 })).toEqual([40, 40]);
  });

  it("puts targets on fuelled runs only, rising, and the race at its target", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 210 };
    const plan = generatePlan(history(rng(9), 20, 3, 45, 120), schedule, { name: "r", day: TODAY + 200, expectedHours: 10 }, TODAY, { ...OPTIONS, carbs: { raceGPerH: 70 } });
    const all = plan.weeks.flatMap((w) => w.sessions);
    for (const x of all) if (x.kind !== "race") expect(x.carbsGPerH !== undefined).toBe(x.kind !== "strength" && x.minutes >= 90);
    const g = all.filter((x) => x.carbsGPerH !== undefined && x.kind !== "race").map((x) => x.carbsGPerH!);
    expect(g[0]).toBe(30);
    g.slice(1).forEach((v, k) => expect(v).toBeGreaterThanOrEqual(g[k]));
    expect(all.find((x) => x.kind === "race")!.carbsGPerH).toBe(70);
    expect(plan.warnings.some((w) => w.includes("g/h"))).toBe(false);
  });
});

describe("schedule", () => {
  it("spreads the other runs around the long run and moves it in a given week", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 210, runsPerWeek: 4 };
    const normal = slotsForWeek(schedule, 0, false);
    expect(normal.slots.map((s) => s.weekday)).toEqual([5, 1, 3, 6]); // Tue, Thu, Sun
    expect(normal.slots[0].minutes).toBe(150); // half the week outside long-run weeks
    expect(slotsForWeek(schedule, 0, true).slots[0].minutes).toBe(210);
    const moved = slotsForWeek({ ...schedule, longRunWeekdayByWeek: new Map([[7, 6]]) }, 7, false);
    expect(moved.longRunWeekday).toBe(6);
  });

  it("suggests a long-run max from the race, held below the weekly volume", () => {
    expect(suggestLongRunMaxMinutes(14, 600)).toBe(300);
    expect(suggestLongRunMaxMinutes(14, 300)).toBe(225);
    expect(suggestLongRunMaxMinutes(3, 600)).toBe(120);
  });
});

describe("generatePlan structure", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 240 };

  it("alternates long-run weeks, which lengthen the long run within the same weekly budget", () => {
    const plan = generatePlan(history(rng(8), 20, 3, 45, 140), schedule, { name: "r", day: TODAY + 200, expectedHours: 6 }, TODAY, OPTIONS);
    const builds = plan.weeks.filter((w) => w.phase === "base" || w.phase === "specific");
    builds.forEach((w, k) => expect(w.longRunWeek).toBe((k + 1) % 2 === 0));
    const long = (w: (typeof builds)[number]) => w.sessions.find((x) => x.kind === "long")?.minutes ?? 0;
    expect(Math.max(...builds.map(long))).toBeGreaterThan(150);
    for (const w of builds) expect(w.plannedMinutes).toBeLessThanOrEqual(300 + 1e-6);
    expect(plan.weeks.some((w) => w.longRunWeek && (w.phase === "deload" || w.phase === "taper"))).toBe(false);
  });

  it("deloads every 4th build week", () => {
    const plan = generatePlan(history(rng(3), 20, 3, 45, 90), schedule, { name: "r", day: TODAY + 200, expectedHours: 5 }, TODAY, OPTIONS);
    const builds = plan.weeks.filter((w) => ["base", "specific", "deload"].includes(w.phase));
    builds.forEach((w, k) => expect(w.phase === "deload").toBe((k + 1) % 4 === 0));
  });

  it("starts with recovery weeks after a recent long race, none after an old one", () => {
    const recent = generatePlan(history(rng(4), 20, 3, 45, 90, 3, 900), schedule, { name: "r", day: TODAY + 150, expectedHours: 5 }, TODAY, OPTIONS);
    const rec = recoveryWeeks(900);
    expect(recent.weeks.slice(0, rec.easy).map((w) => w.phase)).toEqual(new Array(rec.easy).fill("recovery"));
    expect(recent.weeks[rec.easy].phase).toBe("maintenance");
    const old = generatePlan(history(rng(4), 20, 3, 45, 90, 60, 900), schedule, { name: "r", day: TODAY + 150, expectedHours: 5 }, TODAY, OPTIONS);
    expect(old.weeks[0].phase).toBe("base");
  });

  it("doesn't let a recent race raise the long-run allowance", () => {
    const plan = generatePlan(history(rng(5), 20, 3, 45, 90, 10, 600), schedule, { name: "r", day: TODAY + 150, expectedHours: 5 }, TODAY, OPTIONS);
    const firstLong = plan.weeks.flatMap((w) => w.sessions).find((s) => s.kind === "long")!;
    expect(firstLong.minutes).toBeLessThanOrEqual(1.1 * 90 + 1e-6);
  });

  it("warns when the budget can't reach the load before a comparable past race", () => {
    // A big build ending in an 8 h race 200 days ago, then a goal race of
    // the same length on a 2 h/week budget.
    const hist = [...history(rng(6), 30, 6, 80, 180).map((r) => ({ ...r, day: r.day - 200 })), ...history(rng(7), 25, 2, 40, 60)];
    hist.push({ day: TODAY - 200, movingMin: 480, distanceKm: 55, descentM: 2000, steepDescentM: 500, climbM: 2000, mechanical: 450 });
    hist.sort((a, b) => a.day - b.day);
    const small: WeeklySchedule = { weeklyMinutes: 120, longRunWeekday: 5, longRunMaxMinutes: 80, runsPerWeek: 2 };
    const plan = generatePlan(hist, small, { name: "r", day: TODAY + 120, expectedHours: 6 }, TODAY, OPTIONS);
    expect(plan.warnings.some((w) => w.includes("below the level before comparable past races"))).toBe(true);
    expect(plan.budgetBindsFrom).not.toBeNull();
  });
});

describe("steady block on capped long runs", () => {
  it("starts at zero, grows 10 min per earlier capped run, and caps at a third and an hour", () => {
    expect(steadyBlockMinutes(100, 150, 180, [86, 72])).toBe(0); // under the cap
    expect(steadyBlockMinutes(100, 180, 180, [])).toBe(0); // first capped run
    expect(steadyBlockMinutes(100, 180, 180, [86])).toBe(10);
    expect(steadyBlockMinutes(100, 180, 180, [86, 72, 58])).toBe(30);
    expect(steadyBlockMinutes(100, 120, 120, [90, 80, 70, 60, 50])).toBe(40); // a third of 120
    expect(steadyBlockMinutes(400, 210, 210, Array.from({ length: 12 }, (_, k) => 386 - 14 * k))).toBe(60);
  });

  it("starts over after a gap of more than four weeks", () => {
    expect(steadyBlockMinutes(100, 180, 180, [86, 72])).toBe(20);
    expect(steadyBlockMinutes(100, 180, 180, [70, 56])).toBe(0);
    expect(steadyBlockMinutes(100, 180, 180, [86, 50])).toBe(10);
  });

  it("only appears in build weeks once the long run is at the cap, growing and adding load", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 360, longRunWeekday: 5, longRunMaxMinutes: 150 };
    const plan = generatePlan(history(rng(11), 20, 3, 50, 120), schedule, { name: "r", day: TODAY + 150, expectedHours: 4.5 }, TODAY, OPTIONS);
    const longs = plan.weeks.flatMap((w) => w.sessions.filter((x) => x.kind === "long").map((x) => ({ x, phase: w.phase })));
    for (const { x, phase } of longs) {
      if (!x.steadyMinutes) continue;
      expect(["base", "specific"]).toContain(phase);
      expect(x.minutes).toBeGreaterThanOrEqual(0.95 * 150);
      expect(x.mechanical).toBeGreaterThan((x.minutes / 60) * OPTIONS.easyDensity);
      expect(x.steadyMinutes).toBeLessThanOrEqual(x.minutes / 3);
    }
    const blocks = longs.map(({ x }) => x.steadyMinutes ?? 0).filter((m) => m > 0);
    expect(blocks.length).toBeGreaterThan(2);
    expect(Math.max(...blocks)).toBeGreaterThan(blocks[0]);
    expect(longs.some(({ x, phase }) => (phase === "deload" || phase === "taper") && x.steadyMinutes)).toBe(false);
  });
});

describe("steady block on the shorter long runs", () => {
  it("counts the longest long run as reached from the first of a recent run of them", () => {
    expect(longestReachedOn(100, true, [])).toBe(100);
    expect(longestReachedOn(100, false, [])).toBe(Infinity);
    expect(longestReachedOn(100, false, [86, 65, 40])).toBe(40);
    expect(longestReachedOn(100, false, [86, 65, 10])).toBe(65); // 55 days before 65: an earlier build
    expect(longestReachedOn(100, false, [50])).toBe(Infinity);
  });

  it("comes once the longest long run has been reached, on the weeks between too", () => {
    // Long-run weeks reach 180 min; the weeks between hold the long run to 150.
    const schedule: WeeklySchedule = { weeklyMinutes: 300, longRunWeekday: 5, longRunMaxMinutes: 180, longRunWeekEvery: 2 };
    const plan = generatePlan(history(rng(11), 20, 3, 50, 120), schedule, { name: "r", day: TODAY + 180, expectedHours: 4.5 }, TODAY, OPTIONS);
    const longs = plan.weeks.flatMap((w) => w.sessions.filter((x) => x.kind === "long"));
    const firstCapped = longs.findIndex((x) => x.minutes >= 0.95 * 180);
    expect(firstCapped).toBeGreaterThan(0);
    // Never before the longest has been reached.
    expect(longs.slice(0, firstCapped).some((x) => x.steadyMinutes)).toBe(false);
    const shorter = longs.slice(firstCapped).filter((x) => x.minutes >= 0.95 * 150 && x.minutes < 0.95 * 180);
    expect(shorter.some((x) => x.steadyMinutes)).toBe(true);
    for (const x of shorter) expect(x.steadyMinutes ?? 0).toBeLessThanOrEqual(x.minutes / 3);
  });
});

describe("long runs like the race", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 420, longRunWeekday: 5, longRunMaxMinutes: 180 };
  const longsOf = (plan: ReturnType<typeof generatePlan>) => plan.weeks.flatMap((w) => w.sessions.filter((x) => x.kind === "long"));

  it("are at race effort for a race far longer than them, still with the steady block at the cap", () => {
    expect(raceEffortLongRuns({ expectedHours: 10 }, 180)).toBe(true);
    expect(raceEffortLongRuns({ expectedHours: 5.5 }, 180)).toBe(false); // under twice the long run
    expect(raceEffortLongRuns({ expectedHours: 4 }, 90)).toBe(false); // too short a race for race effort every week
    const race = { name: "r", day: TODAY + 150, expectedHours: 10, distanceKm: 70, descentM: 2800 };
    const longs = longsOf(generatePlan(history(rng(11), 20, 3, 50, 120), schedule, race, TODAY, OPTIONS));
    expect(longs.length).toBeGreaterThan(5);
    expect(longs.some((x) => x.steadyMinutes)).toBe(true);
    for (const x of longs) {
      expect(x.raceEffort).toBe(true);
      // Distance between the usual and the race's speed (the ramp), hills
      // at most the race's per km.
      expect(x.distanceKm).toBeLessThanOrEqual((x.minutes / 60) * OPTIONS.speedKmh + 1e-9);
      expect(x.descentM).toBeLessThanOrEqual(40 * x.distanceKm + 1e-9);
    }
  });

  it("ramp to race effort over the 12 weeks before the specific weeks", () => {
    expect(raceEffortShare(20, 8)).toBe(0);
    expect(raceEffortShare(14, 8)).toBe(0.5);
    expect(raceEffortShare(8, 8)).toBe(1);
    expect(raceEffortShare(2, 8)).toBe(1);
    expect(raceEffortShare(Infinity, 8)).toBe(0);
    const race = { name: "r", day: TODAY + 210, expectedHours: 10, distanceKm: 70, descentM: 2800 };
    const plan = generatePlan(history(rng(11), 20, 3, 50, 120), schedule, race, TODAY, OPTIONS);
    expect(plan.raceEffortRampFrom).toBeLessThan(TODAY + 210 - 7 * 12);
    const shares = longsOf(plan).map((x) => x.raceEffortShare!);
    expect(shares[0]).toBe(0);
    expect(shares.at(-1)).toBe(1);
    for (let i = 1; i < shares.length; i++) expect(shares[i]).toBeGreaterThanOrEqual(shares[i - 1]);
    // Faster than the race's pace at first, the race's by the end.
    const longs = longsOf(plan);
    expect(longs[0].distanceKm / (longs[0].minutes / 60)).toBeGreaterThan(9);
    expect(longs.at(-1)!.distanceKm / (longs.at(-1)!.minutes / 60)).toBeCloseTo(7);
  });

  it("stay easy for a shorter race, with the race's hills per km at the speed of easy running", () => {
    const race = { name: "r", day: TODAY + 150, expectedHours: 4.5, distanceKm: 40, descentM: 2000, steepDescentM: 200 };
    const longs = longsOf(generatePlan(history(rng(11), 20, 3, 50, 120), schedule, race, TODAY, OPTIONS));
    expect(longs.some((x) => x.steadyMinutes)).toBe(true);
    for (const x of longs) {
      expect(x.raceEffort).toBeUndefined();
      expect(x.descentM).toBeLessThanOrEqual(50 * x.distanceKm + 1e-9);
      expect(x.steepDescentM).toBeLessThanOrEqual(5 * x.distanceKm + 1e-9);
    }
  });

  it("take the race's hills as their target, not a share of the hills per hour", () => {
    // A hilly race lifts the long run past the old 0.6 x hills per hour;
    // a flat one holds it down, and the week's hills go elsewhere.
    const hist = history(rng(11), 20, 3, 50, 120);
    const at = (descentM: number) => longsOf(generatePlan(hist, schedule, { name: "r", day: TODAY + 150, expectedHours: 4.5, distanceKm: 40, descentM }, TODAY, OPTIONS));
    const none = longsOf(generatePlan(hist, schedule, { name: "r", day: TODAY + 150, expectedHours: 4.5 }, TODAY, OPTIONS));
    const sum = (xs: { descentM: number }[]) => xs.reduce((a, x) => a + x.descentM, 0);
    expect(sum(at(10000))).toBeGreaterThan(sum(none));
    expect(sum(at(200))).toBeLessThan(sum(none));
    for (const x of at(200)) expect(x.descentM).toBeLessThanOrEqual(5 * x.distanceKm + 1e-9);
  });
});

describe("uphill intervals", () => {
  it("split a threshold run into at least two reps that lengthen toward the race", () => {
    expect(thresholdReps(50, 30)).toEqual({ reps: 6, repMinutes: 3 });
    expect(thresholdReps(50, 8)).toEqual({ reps: 3, repMinutes: 6 });
    expect(thresholdReps(30, 8)).toEqual({ reps: 2, repMinutes: 5 });
    for (const minutes of [20, 35, 60, 75]) for (const weeks of [2, 12, 20, 40]) {
      const { reps, repMinutes } = thresholdReps(minutes, weeks);
      expect(reps).toBeGreaterThanOrEqual(2);
      expect(reps * repMinutes).toBeLessThanOrEqual(30);
    }
  });

  it("get the week's hills ahead of the easy runs, within their own allowance", () => {
    const schedule: WeeklySchedule = { weeklyMinutes: 360, runsPerWeek: 5, longRunWeekday: 5, longRunMaxMinutes: 180 };
    const plan = generatePlan(history(rng(8), 12, 5, 50, 120), schedule, { name: "r", day: TODAY + 200, expectedHours: 6 }, TODAY, OPTIONS);
    const weeks = plan.weeks.filter((w) => w.sessions.some((x) => x.kind === "quality"));
    expect(weeks.length).toBeGreaterThan(0);
    for (const w of weeks) {
      const q = w.sessions.find((x) => x.kind === "quality")!;
      expect(q.reps).toBeGreaterThanOrEqual(2);
      expect(q.climbM).toBeLessThanOrEqual(q.allowance!.climbM + 1e-6);
      for (const e of w.sessions.filter((x) => x.kind === "easy")) expect(q.climbM / q.minutes).toBeGreaterThanOrEqual(e.climbM / e.minutes - 1e-9);
    }
    expect(weeks.some((w) => w.sessions.find((x) => x.kind === "quality")!.climbM > 0)).toBe(true);
  });
});

describe("hills per hour", () => {
  const schedule: WeeklySchedule = { weeklyMinutes: 360, runsPerWeek: 5, longRunWeekday: 5, longRunMaxMinutes: 120 };
  const race = { name: "r", day: TODAY + 200, expectedHours: 8 };
  const plan = generatePlan(history(rng(8), 12, 5, 50, 120), schedule, race, TODAY, OPTIONS);
  const rate = (s: { descentM: number; minutes: number }) => s.descentM / (s.minutes / 60);

  it("grow over the build weeks, to at most 1.5x today's", () => {
    const longs = plan.weeks.filter((w) => w.phase === "base").map((w) => w.sessions.find((x) => x.kind === "long")!).filter(Boolean);
    expect(rate(longs.at(-1)!)).toBeGreaterThan(rate(longs[0]) * 1.2);
    for (const w of plan.weeks) for (const x of w.sessions) {
      if (x.kind === "race" || x.kind === "strength" || x.kind === "hike") continue;
      expect(rate(x)).toBeLessThanOrEqual(1.5 * OPTIONS.maxDescentPerHour + 1e-6);
    }
  });

  it("return to the last build week's level after a deload, not the deload's", () => {
    const hills = (w: (typeof plan.weeks)[number]) => w.sessions.filter((x) => x.kind !== "race" && x.kind !== "strength").reduce((a, x) => a + x.descentM, 0);
    const i = plan.weeks.findIndex((w, k) => k > 0 && w.phase === "deload" && plan.weeks[k - 1].phase === "base" && plan.weeks[k + 1]?.phase === "base");
    expect(i).toBeGreaterThan(0);
    expect(hills(plan.weeks[i])).toBeLessThan(hills(plan.weeks[i - 1]));
    expect(hills(plan.weeks[i + 1])).toBeGreaterThanOrEqual(hills(plan.weeks[i - 1]) - 1);
  });

  it("return to the level before a lighter week just run, too", () => {
    const hist = history(rng(8), 12, 5, 50, 120);
    const firstWeek = mondayOf(TODAY) + 7;
    // Last week run with half the hills (a deload); the week before as usual.
    const light = hist.map((r) => (r.day >= firstWeek - 7 ? { ...r, descentM: r.descentM / 2, steepDescentM: r.steepDescentM / 2, climbM: r.climbM / 2 } : r));
    const twoBefore = hist.filter((r) => r.day >= firstWeek - 14 && r.day < firstWeek - 7).reduce((a, r) => a + r.descentM, 0);
    const first = generatePlan(light, schedule, race, TODAY, OPTIONS).weeks[0];
    expect(first.phase).toBe("base");
    expect(first.sessions.reduce((a, x) => a + x.descentM, 0)).toBeGreaterThanOrEqual(twoBefore - 1);
  });

  it("leave race week short runs only, no long run", () => {
    const week = plan.weeks.find((w) => w.phase === "race")!;
    const runs = week.sessions.filter((x) => x.kind !== "race" && x.kind !== "strength");
    expect(runs.every((x) => x.kind === "easy" && x.minutes <= 40)).toBe(true);
  });
});
