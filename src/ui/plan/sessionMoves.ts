// Moving a build session to a day of the athlete's own, and intervals
// uphill or flat (user request, 2026-11-30). Both hold from the session's
// week on, until changed (planFromSettings.ts stickyAt), unlike a
// long-run move, which is one week's.
import { dateOfDayNumber } from "../../plan/historyFromRuns";
import { mondayOf, type MovableSession, type PlannedSession, type PlanWeek } from "../../plan/planGenerator";
import { planSettingsStore } from "../../storage/planSettings";
import type { SessionMove } from "./MoveSessionSheet";
import { sessionTitle, shortDate, weekdayOf } from "./planCopy";

export function movableOf(s: PlannedSession): MovableSession | null {
  if (s.kind === "quality" || s.kind === "descent" || s.kind === "hike") return s.kind;
  return s.kind === "easy" && s.hillSprints ? "hillSprints" : null;
}

/** Drops the week's and later weeks' entries, then sets `value` from the week. */
function fromWeek<T>(byMonday: Record<string, T> | undefined, weekStart: number, value: T): Record<string, T> {
  const key = dateOfDayNumber(weekStart);
  const kept = Object.fromEntries(Object.entries(byMonday ?? {}).filter(([k]) => k < key));
  return { ...kept, [key]: value };
}

export function moveSessionFrom(kind: MovableSession, weekStart: number, weekday: number | null) {
  planSettingsStore.set((s) => ({ ...s, sessionMoves: { ...s.sessionMoves, [kind]: fromWeek(s.sessionMoves[kind], weekStart, weekday) } }));
}

export function setFlatIntervalsFrom(weekStart: number, flat: boolean) {
  planSettingsStore.set((s) => ({ ...s, flatIntervals: fromWeek(s.flatIntervals, weekStart, flat) }));
}

/** Move and terrain controls for a session today or later and not ticked
 * done; past ones are done or missed, and a re-plan counts a moved past
 * one as done. */
export function sessionControls(s: PlannedSession, weeks: PlanWeek[] | undefined, today: number, done: boolean, onDone: () => void) {
  const kind = movableOf(s);
  if (!kind || s.day < today || done) return {};
  const weekStart = mondayOf(s.day);
  const longDay = weeks?.find((w) => w.start === weekStart)?.sessions.find((x) => x.kind === "long")?.day;
  const move: SessionMove = {
    title: `Move the ${kind === "hillSprints" ? "hill sprints" : sessionTitle(s).toLowerCase()}`,
    help: "This week and every week after, until you change it. The other runs fit around it.",
    weekStart,
    currentWeekday: weekdayOf(s.day),
    blocked: longDay === undefined ? [] : [longDay],
    canAuto: true,
    onMove: (wd) => {
      moveSessionFrom(kind, weekStart, wd);
      onDone();
    },
  };
  const terrain = kind === "quality" ? { flat: !!s.flat, onChange: (flat: boolean) => setFlatIntervalsFrom(weekStart, flat) } : undefined;
  return { move, terrain };
}

/** The long run's move: this week only. */
export function longRunMove(weekStart: number, currentWeekday: number, onMove: (weekday: number) => void): SessionMove {
  return {
    title: `Move the long run, week of ${shortDate(weekStart)}`,
    help: "The other runs move to fit around it. Later weeks keep their own day.",
    weekStart,
    currentWeekday,
    blocked: [],
    canAuto: false,
    onMove: (wd: number | null) => wd !== null && onMove(wd),
  };
}
