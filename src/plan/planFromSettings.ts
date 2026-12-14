// From the stored plan settings to a generated plan: the glue between the
// browser's state (storage/planSettings.ts, the run history) and the pure
// generator. Pure, so the re-plan rule and the inputs mapping are tested.
import { expectedHoursOf, type PlanSettings } from "../storage/planSettings";
import { dayNumberOf, planOptionsFromHistory, usesGenericPlanOptions, type DatedHistoryRun } from "./historyFromRuns";
import { strengthRampLevel } from "./strengthRamp";
import type { GuardRun } from "./sessionGuard";
import { generatePlan, mondayOf, MOVABLE_SESSIONS, type HistoryRun, type SessionPins, suggestLongRunMaxMinutes, type Plan, type SessionKind, type WeeklySchedule } from "./planGenerator";

export interface PlanSnapshot {
  version: 1;
  /** Day number the plan was generated on, and that day's Monday. */
  generatedOn: number;
  weekOf: number;
  inputsKey: string;
  generic: boolean;
  plan: Plan;
}

export type PlanBlocker = "noRace" | "noPrediction" | "noHistory";

export interface CarbInputs {
  /** Race-day carbs, g/h (the planner's fuelling setting). */
  raceGPerH: number;
  /** Where the long-run ladder starts (carbLadder.ladderStart). */
  startGPerH: number;
}

/** Expected hours rounded to 15 min before they size a plan, so a small
 * change to a physiology setting doesn't reshuffle the weeks. */
export const roundedExpectedHours = (hours: number) => Math.round(hours * 4) / 4;

/**
 * What the athlete set: a change re-plans at once. The predicted finish is
 * left out on purpose: it moves whenever the model learns from a new run
 * (modelRefresh.ts refits after each sync), and that must not reshuffle
 * the current week. A new prediction is picked up on Monday's re-plan, or
 * with "Re-plan now". The athlete's own expected time is in.
 */
export function planInputsKey(settings: PlanSettings, carbs: CarbInputs): string | null {
  const race = settings.goalRace;
  const hours = race && expectedHoursOf(race);
  if (!race || !hours) return null;
  // The leading version bumps when the generator's output changes shape,
  // so stored snapshots regenerate.
  return JSON.stringify([
    24, race.courseId, race.date, race.descentM, race.steepDescentM, race.distanceKm, race.expectedHoursOverride && roundedExpectedHours(race.expectedHoursOverride),
    settings.bRaces, settings.schedule, settings.longRunMoves, settings.sessionMoves, settings.flatIntervals, carbs.raceGPerH, settings.carbsStartGPerH, settings.strengthStartedOn, settings.pastGoalRaces,
  ]);
}

/** A run counts as well past its plan beyond this many metres of descent
 * or climb, or this share of the planned amount, whichever is more. */
export const OVERSHOOT_M = 100;
export const OVERSHOOT_SHARE = 0.25;

/**
 * A run since the snapshot was made (and before today: the generator reads
 * runs before today only) that went well past its day's planned descent or
 * climb. Runs before the snapshot are already in it, so a re-plan clears
 * this.
 */
export function overshotSincePlanned(snapshot: PlanSnapshot, history: GuardRun[], today: number): boolean {
  const days = new Set(history.filter((r) => r.day >= Math.max(snapshot.generatedOn, snapshot.weekOf) && r.day < today).map((r) => r.day));
  if (days.size === 0) return false;
  const sessions = snapshot.plan.weeks.flatMap((w) => w.sessions).filter((s) => s.kind !== "strength" && s.kind !== "race");
  for (const day of days) {
    const done = history.filter((r) => r.day === day);
    const planned = sessions.filter((s) => s.day === day);
    for (const q of ["descentM", "climbM"] as const) {
      const p = planned.reduce((a, s) => a + s[q], 0);
      if (done.reduce((a, r) => a + r[q], 0) > p + Math.max(OVERSHOOT_M, OVERSHOOT_SHARE * p)) return true;
    }
  }
  return false;
}

/** Re-plan only on a new week, changed inputs, no snapshot, the goal race
 * just run (its days off start at once), or a run well past its planned
 * descent or climb (the rest of the week takes less): a sync during the
 * week otherwise keeps the current week as it is. */
export function needsReplan(snapshot: PlanSnapshot | null, today: number, inputsKey: string, history: GuardRun[] = []): boolean {
  return (
    !snapshot ||
    snapshot.weekOf !== mondayOf(today) ||
    snapshot.inputsKey !== inputsKey ||
    (snapshot.plan.status === "ok" && snapshot.plan.weeks.some((w) => w.sessions.some((s) => s.kind === "race" && s.day < today))) ||
    overshotSincePlanned(snapshot, history, today)
  );
}

export function scheduleFromSettings(settings: PlanSettings, expectedHours: number): WeeklySchedule {
  const s = settings.schedule;
  return {
    weeklyMinutes: s.weeklyMinutes,
    runsPerWeek: s.runsPerWeek,
    longRunWeekday: s.longRunWeekday,
    longRunMaxMinutes: Math.min(s.weeklyMinutes, s.longRunMaxMinutes ?? suggestLongRunMaxMinutes(expectedHours, s.weeklyMinutes)),
    longRunWeekEvery: s.longRunWeekEvery,
    longRunWeekdayByWeek: new Map(Object.entries(settings.longRunMoves).map(([monday, weekday]) => [dayNumberOf(monday), weekday])),
    sessionDaysFor: (monday) => sessionPinsAt(settings, monday),
    flatIntervalsFor: (monday) => stickyAt(settings.flatIntervals, monday) ?? false,
  };
}

/** A setting that holds from its week on: the entry of the latest Monday
 * (YYYY-MM-DD) at or before `monday`'s. */
export function stickyAt<T>(byMonday: Record<string, T>, monday: number): T | undefined {
  let best: string | undefined;
  for (const k of Object.keys(byMonday)) if (dayNumberOf(k) <= monday && (best === undefined || k > best)) best = k;
  return best === undefined ? undefined : byMonday[best];
}

/** The week's pinned session days (PlanSettings.sessionMoves). */
export function sessionPinsAt(settings: Pick<PlanSettings, "sessionMoves">, monday: number): SessionPins {
  const pins: SessionPins = {};
  for (const k of MOVABLE_SESSIONS) {
    const wd = stickyAt(settings.sessionMoves[k] ?? {}, monday);
    if (wd !== undefined && wd !== null) pins[k] = wd;
  }
  return pins;
}

/** Strava hikes as climb-and-descent-only entries for the generator's
 * history (no time, distance or load): they count toward the weekly limits
 * and the climb reference, and toward overshootSincePlanned. */
export function hikeHillRuns(settings: PlanSettings): HistoryRun[] {
  return Object.values(settings.hikeHillsFromStrava).map((h) => ({
    day: dayNumberOf(h.date), movingMin: 0, distanceKm: 0, descentM: h.descentM, steepDescentM: 0, climbM: h.climbM, mechanical: 0,
  }));
}

/** The hill sprints were added to the plan this week: a plan begun before
 * it counts their progression from here, so they start at the bottom. */
const HILL_SPRINTS_FROM = "2026-11-23";

/** Full weeks from the plan's first Monday (or HILL_SPRINTS_FROM, if
 * later) to today's, for PlanOptions.weeksSinceStart. */
function weeksSince(startedOn: string | null, today: number): number {
  if (!startedOn) return 0;
  const from = Math.max(mondayOf(dayNumberOf(startedOn)), dayNumberOf(HILL_SPRINTS_FROM));
  return Math.max(0, (mondayOf(today) - from) / 7);
}

export function planFromSettings(
  history: DatedHistoryRun[],
  settings: PlanSettings,
  today: number,
  carbs: CarbInputs,
  /** Runs the athlete confirmed as races (StoredRun.raceTag). */
  raceRunIds: ReadonlySet<string> = new Set(),
  /** PlanOptions.doneThisWeek (planLog.ts's kindsDoneThisWeek). */
  doneThisWeek: SessionKind[] = [],
): { snapshot: PlanSnapshot } | { blocker: PlanBlocker } {
  const race = settings.goalRace;
  if (!race) return { blocker: "noRace" };
  const hours = expectedHoursOf(race);
  if (!hours) return { blocker: "noPrediction" };
  if (history.length === 0) return { blocker: "noHistory" };
  const inputsKey = planInputsKey(settings, carbs)!;
  // The generator itself only reads runs before today.
  const past = history.filter((r) => r.day < today);
  const plan = generatePlan(
    [...past, ...hikeHillRuns(settings).filter((r) => r.day < today)],
    scheduleFromSettings(settings, roundedExpectedHours(hours)),
    {
      name: race.name,
      day: dayNumberOf(race.date),
      expectedHours: roundedExpectedHours(hours),
      descentM: race.descentM ?? undefined,
      steepDescentM: race.steepDescentM ?? undefined,
      distanceKm: race.distanceKm ?? undefined,
    },
    today,
    {
      ...planOptionsFromHistory(past, today),
      strengthSessions: settings.schedule.strengthSessions,
      strengthCountsInBudget: settings.schedule.strengthCountsInBudget,
      strengthLevel: strengthRampLevel(settings.strengthStartedOn, [...Object.keys(settings.strengthDone), ...Object.keys(settings.strengthFromStrava)], today),
      carbs: { raceGPerH: carbs.raceGPerH, startGPerH: carbs.startGPerH },
      includeCurrentWeek: true,
      doneThisWeek,
      bRaces: settings.bRaces.map((b) => ({ name: b.name, day: dayNumberOf(b.date), expectedHours: b.expectedHours, descentM: b.descentM ?? undefined })),
      weeksSinceStart: weeksSince(settings.strengthStartedOn, today),
      raceDays: [
        dayNumberOf(race.date),
        ...settings.pastGoalRaces.map(dayNumberOf),
        ...history.filter((r) => raceRunIds.has(r.runId)).map((r) => r.day),
      ],
    },
  );
  return { snapshot: { version: 1, generatedOn: today, weekOf: mondayOf(today), inputsKey, generic: usesGenericPlanOptions(past), plan } };
}
