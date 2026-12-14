// PLAN.md §15 layer 4: the plan generator, fixed (prior) ramp first. A pure
// function of the run history, the athlete's weekly availability and the
// goal race, so re-planning after a new activity is just a re-run.
//
// Week by week from the next Monday to race week:
//   - the weekly mechanical target comes from the chronic level the ledger
//     would reach with everything planned so far (same capSpikes + ewma as
//     the ledger), ramped by a fixed % per week, with deloads, recovery
//     weeks after a recent race, and a taper;
//   - hours are a hard cap: every session fits its availability slot. On
//     this athlete's runs load per hour tracks speed (rank correlation
//     0.73), not terrain (-0.19), so the only density lever is intensity:
//     one quality session per build week, never the day after the long run.
//     What that can't make up shows as "budget binds" rather than more
//     intensity (the intensity default leans polarized);
//   - every session is checked against sessionGuard.ts's per-run reference,
//     which includes the sessions planned in earlier weeks;
//   - descent and steep descent progress as their own weekly targets;
//   - once the long run reaches the athlete's longest-run cap, it grows in
//     intensity instead of time: a steady block at race effort near its
//     end, a little longer each capped long run (steadyBlockMinutes).
// Strength sessions are scheduled but carry no running load.
//
// Constants marked "assumption" are starting values to check, not
// findings. The fitted responsiveness (responseModel.ts) failed stage 3's
// bar, so `rampPerWeek` is the prior; it is the hook for scaling later.

import { ACUTE_TAU_DAYS, CHRONIC_TAU_DAYS, capSpikes, ewma } from "./loadLedger";
import { referenceAt, runReferences, sessionAllowance, type GuardRun, type RunReference } from "./sessionGuard";

export interface HistoryRun extends GuardRun {
  /** Mechanical load (loadLedger.ts units). */
  mechanical: number;
}

export interface AvailabilitySlot {
  /** 0 = Monday ... 6 = Sunday. */
  weekday: number;
  minutes: number;
}

/**
 * What the athlete sets (user design, 2026-10-21): a weekly running
 * volume, a preferred long-run day that a given week can move, and the
 * longest long run they can fit (suggestLongRunMaxMinutes proposes one from
 * the race). The other runs are spread over the remaining days.
 */
export interface WeeklySchedule {
  weeklyMinutes: number;
  /** 0 = Monday ... 6 = Sunday. */
  longRunWeekday: number;
  /** Per-week moves of the long run: Monday's day number -> weekday. */
  longRunWeekdayByWeek?: Map<number, number>;
  longRunMaxMinutes: number;
  /** Long runs reach longRunMaxMinutes only every this-many build weeks
   * (long-run weeks; the week's other runs shrink to keep the budget). In
   * the other weeks the long run is held to `normalLongRunShare` of the
   * week. 1 = every build week may reach the max. */
  longRunWeekEvery?: number;
  normalLongRunShare?: number;
  /** Runs per week including the long run. */
  runsPerWeek?: number;
  /** The athlete's days for the build sessions, by week (Monday's day
   * number): a pinned day becomes a run day if it isn't one. */
  sessionDaysFor?: (weekStart: number) => SessionPins;
  /** Intervals on the flat (a track) rather than uphill, by week. */
  flatIntervalsFor?: (weekStart: number) => boolean;
}

/** Sessions the athlete can move to a day of their own (user request,
 * 2026-11-30), in the order they claim a day. */
export const MOVABLE_SESSIONS = ["quality", "descent", "hike", "hillSprints"] as const;
export type MovableSession = (typeof MOVABLE_SESSIONS)[number];
export type SessionPins = Partial<Record<MovableSession, number>>;

/**
 * The other run days with the pinned ones swapped in: a pinned weekday
 * that isn't a run day takes the place of the nearest unpinned one (the
 * later on a tie). A pin on the long-run day is ignored. Pinned days come
 * first, so a light week, which drops trailing days, keeps them.
 */
export function pinRunDays(others: number[], longDay: number, pins: SessionPins): number[] {
  const wanted = [...new Set(MOVABLE_SESSIONS.map((k) => pins[k]).filter((wd): wd is number => wd !== undefined && wd !== longDay))];
  const days = [...others];
  for (const wd of wanted) {
    if (days.includes(wd)) continue;
    const free = days.filter((d) => !wanted.includes(d)).sort((a, b) => Math.abs(a - wd) - Math.abs(b - wd) || b - a);
    if (free.length) days[days.indexOf(free[0])] = wd;
  }
  return [...wanted.filter((wd) => days.includes(wd)), ...days.filter((d) => !wanted.includes(d))];
}

/** Assumption: the other runs are at most this long, so the week's volume
 * spreads over several days rather than two long ones. */
const MAX_OTHER_RUN_MINUTES = 75;

/**
 * Assumption, a starting suggestion for the athlete to change: a longest
 * training run of about 35% of the race's expected duration, between 2 and
 * 5 h, and at most 75% of the weekly volume. Common ultra practice puts
 * the longest runs at a few hours, well short of race duration; no study
 * read so far fixes the share.
 */
export function suggestLongRunMaxMinutes(raceExpectedHours: number, weeklyMinutes: number): number {
  const byRace = Math.min(300, Math.max(120, 0.35 * raceExpectedHours * 60));
  return Math.round(Math.min(byRace, 0.75 * weeklyMinutes) / 15) * 15;
}

/** The long run's cap outside long-run weeks. */
export const normalLongRunMinutes = (schedule: WeeklySchedule) =>
  (schedule.longRunWeekEvery ?? 2) === 1 ? schedule.longRunMaxMinutes : Math.min(schedule.longRunMaxMinutes, (schedule.normalLongRunShare ?? 0.5) * schedule.weeklyMinutes);

/** The week's run days and their caps from the schedule. */
export function slotsForWeek(schedule: WeeklySchedule, weekStart: number, longRunWeek: boolean): { slots: AvailabilitySlot[]; longRunWeekday: number } {
  const longDay = schedule.longRunWeekdayByWeek?.get(weekStart) ?? schedule.longRunWeekday;
  const runs = schedule.runsPerWeek ?? 4;
  const longMinutes = longRunWeek || (schedule.longRunWeekEvery ?? 2) === 1 ? schedule.longRunMaxMinutes : normalLongRunMinutes(schedule);
  const others = pinRunDays(spreadDays(longDay, runs - 1), longDay, schedule.sessionDaysFor?.(weekStart) ?? {});
  return {
    longRunWeekday: longDay,
    slots: [{ weekday: longDay, minutes: longMinutes }, ...others.map((weekday) => ({ weekday, minutes: MAX_OTHER_RUN_MINUTES }))],
  };
}

/** Other run days as offsets from the long run, by runs per week: spread
 * through the week, with a short run the day after the long run from 4 a
 * week (for a Saturday long run: 3 a week Tue/Thu, 4 adds Sunday). */
const OTHER_RUN_OFFSETS: number[][] = [[], [], [-3], [-4, -2], [-4, -2, 1], [-5, -3, -1, 1], [-5, -4, -3, -1, 1], [-6, -5, -4, -3, -2, -1]];

function spreadDays(longDay: number, count: number): number[] {
  const offsets = OTHER_RUN_OFFSETS[Math.max(0, Math.min(7, count + 1))];
  // In priority order: a week too light for every day drops the last first.
  return offsets.map((o) => (((longDay + o) % 7) + 7) % 7);
}

export interface GoalRace {
  name: string;
  /** Days since 1970-01-01. */
  day: number;
  expectedHours: number;
  /** Total and steep (< -17%) descent of the course, if known. */
  descentM?: number;
  steepDescentM?: number;
  /** Course length, if known: long runs take the race's hills per km. */
  distanceKm?: number;
}

/** A race that matters but isn't the goal (user request, 2026-12-14):
 * tapered for and recovered from by its length, inside the build to the
 * goal race. */
export interface BRace {
  name: string;
  /** Days since 1970-01-01. */
  day: number;
  expectedHours: number;
  descentM?: number;
  steepDescentM?: number;
}

/** A B race the plan can't fit as asked: `inGoalTaper`, it falls in the
 * goal race's taper and isn't planned; `afterGoal`, on or after the goal
 * race; `intoGoalTaper`, its recovery runs into the goal race's taper and
 * is cut short; `littleBuild`, fewer than MIN_BUILD_WEEKS_AFTER_B build
 * weeks between its recovery and the goal race's taper; `overlap`, its
 * taper starts before the B race before it (`other`) has been recovered
 * from. */
export interface RaceConflict {
  day: number;
  name: string;
  issue: "inGoalTaper" | "afterGoal" | "intoGoalTaper" | "littleBuild" | "overlap";
  buildWeeks?: number;
  other?: string;
}

export interface PlanOptions {
  /** Assumption: chronic load +5% per build week, about 5% more weekly
   * volume per week once on the ramp (inside the common <= 10%/week
   * guidance). */
  rampPerWeek?: number;
  /** Assumption: every 4th build week is a deload at 70% of the week
   * before. */
  deloadEvery?: number;
  deloadFactor?: number;
  /** Load per hour on easy and on quality (threshold) running. Take them
   * from the athlete's own runs (median and 90th percentile). */
  easyDensity: number;
  maxDensity: number;
  /** Typical km per hour, to turn session minutes into distance. */
  speedKmh: number;
  /** Descent and steep descent per hour the athlete's terrain allows on a
   * descent-focused session. */
  maxDescentPerHour: number;
  maxSteepDescentPerHour: number;
  /** Climb per hour on such a run (90th percentile); maxDescentPerHour
   * without it. */
  maxClimbPerHour?: number;
  /** Strength sessions per week, and whether their minutes count inside
   * the availability (PLAN.md: the athlete chooses). Each session lasts
   * STRENGTH_MINUTES of its focus unless `strengthMinutes` overrides it. */
  strengthSessions?: number;
  strengthMinutes?: number;
  strengthCountsInBudget?: boolean;
  /** Level on the strength ramp at the first plan week (strengthRamp.ts);
   * 0 without it. The plan assumes its sessions get done, one level a week. */
  strengthLevel?: number;
  /** Gut training (user request, 2026-10-21): carbs per hour on runs of
   * FUELLED_RUN_MINUTES or more, from what the athlete has shown they can
   * take (their logged intake, or `startGPerH`) up to the race's planned
   * intake, `stepGPerH` more on each such run. Off without a race target. */
  carbs?: { raceGPerH: number; startGPerH?: number; stepGPerH?: number };
  /** Plan the rest of the current week too (from `today`), with the week's
   * budget and target reduced by what's already been run since Monday.
   * Without it the plan starts next Monday. */
  includeCurrentWeek?: boolean;
  /** Session kinds already run this week, as planned on their day (a
   * mid-week re-plan): the week's one uphill-interval session, descent
   * session or hike isn't planned a second time. */
  doneThisWeek?: SessionKind[];
  /** Full weeks since the plan began (its first Monday), for the hill
   * sprints' progression. */
  weeksSinceStart?: number;
  /** Days of user-confirmed races and the goal race: a run on one counts
   * as a race for the recovery after it and for the session guard,
   * whatever its size against the athlete's recent runs. */
  raceDays?: number[];
  /** B races: ahead, tapered for and recovered from in the plan; past
   * ones not yet synced still get their recovery. */
  bRaces?: BRace[];
}

export type Phase = "recovery" | "maintenance" | "base" | "specific" | "deload" | "taper" | "race";
export type SessionKind = "long" | "easy" | "quality" | "descent" | "hike" | "strength" | "race";

/** What a strength session works on (copy in ui/plan/strengthCopy.ts). */
export type StrengthFocus = "general" | "build" | "nearHeavy" | "heavy" | "heavyJumps" | "maintenance" | "power" | "circuit" | "deload" | "sharpen";

export interface PlannedSession {
  day: number;
  kind: SessionKind;
  minutes: number;
  distanceKm: number;
  mechanical: number;
  descentM: number;
  steepDescentM: number;
  /** Elevation gain, m. Runs plan it with the descent (a route climbs what
   * it descends), within its own weekly and per-run limits. */
  climbM: number;
  /** Carbs to take, g per hour (runs of FUELLED_RUN_MINUTES or more). */
  carbsGPerH?: number;
  /** Long runs at the time cap: minutes near the end at steady race effort
   * (up to LT1) rather than easy. The rest of the run stays easy. */
  steadyMinutes?: number;
  /** Long runs for a race far longer than them (raceEffortLongRuns): at
   * race effort, not easy, until any steady block. */
  raceEffort?: boolean;
  /** Race-effort long runs: 0 = the athlete's normal long-run effort, 1 =
   * race effort (raceEffortShare); the heart rate in between is the UI's. */
  raceEffortShare?: number;
  /** The session guard's limits on this day: show the session as "N min or
   * M km, whichever comes first" from these, not from the speed estimate. */
  allowance?: RunReference;
  /** Strength sessions: what to work on. */
  strengthFocus?: StrengthFocus;
  /** Weighted uphill hikes: pack weight, % of body weight. */
  packPct?: number;
  /** Easy runs in base: short hill sprints at the end, this many. */
  hillSprints?: number;
  /** Race sessions: the race's name, and whether it's a B race. */
  raceName?: string;
  bRace?: boolean;
  /** Threshold runs on the flat (a track), with no climb. */
  flat?: boolean;
  /** Threshold runs: the reps (uphill where the week's hills allow). */
  reps?: number;
  repMinutes?: number;
}

/** Runs this long or longer get a carb target. */
export const FUELLED_RUN_MINUTES = 90;

/**
 * Assumption, for gut training: start at the athlete's demonstrated
 * intake (30 g/h without one) and add 5 g/h on each fuelled run up to the
 * race's planned intake, then hold it there. Studies of "training the gut"
 * (e.g. Costa et al. 2017, two weeks of daily high-carb intake during
 * exercise) found fewer GI symptoms and better absorption; the step size
 * and starting point here are this design's.
 */
export function carbTargets(fuelledRunCount: number, carbs: NonNullable<PlanOptions["carbs"]>): number[] {
  const start = Math.min(carbs.raceGPerH, carbs.startGPerH ?? 30);
  const step = carbs.stepGPerH ?? 5;
  return Array.from({ length: fuelledRunCount }, (_, k) => Math.min(carbs.raceGPerH, start + step * k));
}

export interface PlanWeek {
  /** Monday. */
  start: number;
  phase: Phase;
  /** Chronic mechanical level (per day) at the start of the week. */
  chronicAtStart: number;
  targetMechanical: number;
  plannedMechanical: number;
  plannedMinutes: number;
  budgetMinutes: number;
  /** True when the target needed more than the budget at max density. */
  budgetBinds: boolean;
  /** A long-run week: longer long run, shorter other runs. */
  longRunWeek: boolean;
  /** Set when the week has days off after a race: the first day running
   * (or strength) may start again. */
  restUntil?: number;
  /** A B race's week: its days off start the day after it (`restUntil`
   * is about those, not the days before the race). */
  restFrom?: number;
  sessions: PlannedSession[];
  notes: string[];
}

export interface Plan {
  /** "racePast": the goal race is before today and its recovery is over,
   * so there is nothing to plan; the weeks are empty. "recovering": the
   * goal race is before today and the weeks are its recovery only. */
  status: "ok" | "recovering" | "racePast";
  weeks: PlanWeek[];
  /** Chronic mechanical level on race morning if the plan is followed. */
  projectedChronicAtRace: number;
  /** Capped chronic level the day before each past race of 0.5-2x the
   * goal's expected duration: descriptive, until stage 5's readiness. */
  comparableRaces: { day: number; movingMin: number; chronicBefore: number }[];
  /** First week the budget binds, or null. */
  budgetBindsFrom: number | null;
  /** Race-effort long runs (raceEffortLongRuns): the Monday their ramp to
   * race effort starts from. Normal long-run effort is read from the runs
   * before it, so following the ramp doesn't move its start. */
  raceEffortRampFrom?: number;
  warnings: string[];
  /** B races the plan can't fit as asked. */
  raceConflicts?: RaceConflict[];
}

/**
 * Assumption, to check against primary sources on post-ultra recovery
 * (PLAN.md §15 "After a race"): easy weeks then maintenance weeks after a
 * race, by its duration.
 */
export function recoveryWeeks(raceMovingMin: number): { easy: number; maintenance: number } {
  if (raceMovingMin < 90) return { easy: 0, maintenance: 0 };
  if (raceMovingMin < 240) return { easy: 1, maintenance: 0 };
  if (raceMovingMin < 600) return { easy: 1, maintenance: 1 };
  return { easy: 2, maintenance: 1 };
}

/**
 * Days with no running and no strength after a race, by its duration
 * (user request, 2026-10-26: a forced break, then a gradual return).
 * Assumption: few sources measure it. After a 166 km mountain ultra,
 * neuromuscular function had mostly recovered by day 9 and fully by day
 * 16 (Millet et al. 2011); clinical advice for marathoners is no running
 * for at least 3 days. The easy and maintenance weeks (recoveryWeeks)
 * then cover the rest of that window.
 */
export function restDaysAfter(raceMovingMin: number): number {
  if (raceMovingMin < 90) return 0;
  if (raceMovingMin < 240) return 3;
  if (raceMovingMin < 600) return 5;
  return 7;
}

/**
 * Taper, by race duration: weekly load as a fraction of the last full
 * week, last entry = race week (excluding the race). Bosquet et al. 2007's
 * meta-analysis (pre-planned taper, mostly swimmers, cyclists and runners)
 * found 8-14 days with a 41-60% volume cut, intensity and frequency kept,
 * worked best; the split over two weeks and the ultra/short cut-off are
 * this design's assumption.
 */
export function taperFractions(expectedHours: number): number[] {
  return expectedHours >= 3 ? [0.7, 0.5] : [0.6];
}

/** Assumption: fewer build weeks than this between a B race's recovery
 * and the goal race's taper is worth a warning: about one build block
 * (three build weeks and a deload) to gain from before tapering again. */
export const MIN_BUILD_WEEKS_AFTER_B = 4;

/** A week set by a B race: its taper (load as a fraction of the last full
 * week), its race week, or its recovery. */
export interface BRaceWeek {
  phase: "taper" | "race" | "recovery" | "maintenance";
  fraction?: number;
  race: BRace;
}

/**
 * The weeks the B races ahead set, by Monday, from `firstWeek`: each
 * tapered for by its length like a goal race (taperFractions) and
 * recovered from by its length (recoveryWeeks). The goal race's taper
 * always wins; a later B race's taper wins over an earlier one's
 * recovery. Races that don't fit come back as conflicts.
 */
export function bRaceWeeks(bRaces: BRace[], firstWeek: number, goalDay: number, goalTaperWeeks: number, today: number): { weeks: Map<number, BRaceWeek>; conflicts: RaceConflict[] } {
  const weeks = new Map<number, BRaceWeek>();
  const conflicts: RaceConflict[] = [];
  const goalTaperFrom = mondayOf(goalDay) - 7 * (goalTaperWeeks - 1);
  let prev: { name: string; recoveredBy: number } | null = null;
  for (const b of [...bRaces].filter((x) => x.day >= today).sort((x, y) => x.day - y.day)) {
    const at = (issue: RaceConflict["issue"], extra: Partial<RaceConflict> = {}) => conflicts.push({ day: b.day, name: b.name, issue, ...extra });
    if (b.day >= goalDay) {
      at("afterGoal");
      continue;
    }
    const raceWeek = mondayOf(b.day);
    if (raceWeek >= goalTaperFrom) {
      at("inGoalTaper");
      continue;
    }
    const taper = taperFractions(b.expectedHours);
    const rec = recoveryWeeks(b.expectedHours * 60);
    const taperFrom = raceWeek - 7 * (taper.length - 1);
    const recoveredBy = raceWeek + 7 * (1 + rec.easy + rec.maintenance);
    if (prev && taperFrom < prev.recoveredBy) at("overlap", { other: prev.name });
    if (recoveredBy > goalTaperFrom) at("intoGoalTaper");
    else if ((goalTaperFrom - recoveredBy) / 7 < MIN_BUILD_WEEKS_AFTER_B) at("littleBuild", { buildWeeks: (goalTaperFrom - recoveredBy) / 7 });
    const set = (monday: number, week: BRaceWeek) => {
      if (monday >= firstWeek && monday < goalTaperFrom) weeks.set(monday, week);
    };
    taper.forEach((fraction, k) => set(taperFrom + 7 * k, { phase: k === taper.length - 1 ? "race" : "taper", fraction, race: b }));
    for (let j = 1; j <= rec.easy + rec.maintenance; j++) set(raceWeek + 7 * j, { phase: j <= rec.easy ? "recovery" : "maintenance", race: b });
    prev = { name: b.name, recoveredBy };
  }
  return { weeks, conflicts };
}

/** Assumption: a long run of at least this share of the athlete's
 * longest-run cap counts as at the cap (planned runs are floored to whole
 * minutes, done ones rarely land on the exact minute). */
export const CAPPED_LONG_RUN_SHARE = 0.95;

/** Assumption: the race lasts at least this many times the longest long
 * run, and at least RACE_EFFORT_MIN_RACE_HOURS, before the long run is run
 * at race effort. Effort that low (well under LT1 for a race this long) is
 * sustainable for a training run; for a shorter race, race effort is too
 * hard to repeat every week, so the long run stays easy and slower. */
const RACE_EFFORT_RACE_SHARE = 2;
const RACE_EFFORT_MIN_RACE_HOURS = 5;

/** Assumption, not fitted: race-effort long runs move from the athlete's
 * normal long-run effort to race effort over this many weeks, reaching it
 * as the specific weeks start. */
const RACE_EFFORT_RAMP_WEEKS = 12;

/** 0 to 1 by weeks to race: 1 from `fullAt` weeks out (the specific weeks'
 * start), 0 RACE_EFFORT_RAMP_WEEKS before that. By weeks to race, so a
 * re-plan keeps each week's step. */
export function raceEffortShare(weeksToRace: number, fullAt: number): number {
  if (!Number.isFinite(weeksToRace)) return 0;
  return Math.max(0, Math.min(1, 1 - (weeksToRace - fullAt) / RACE_EFFORT_RAMP_WEEKS));
}

/** Whether the plan's long runs are at race effort (else easy, with the
 * steady block once at the cap). */
export const raceEffortLongRuns = (race: Pick<GoalRace, "expectedHours">, longRunMaxMinutes: number) =>
  race.expectedHours >= RACE_EFFORT_MIN_RACE_HOURS && race.expectedHours * 60 >= RACE_EFFORT_RACE_SHARE * longRunMaxMinutes;
/**
 * Strength blocks by weeks to race (PLAN.md §15, strength sessions).
 * Uphill Athlete's order: general strength, then max strength, then
 * muscular endurance (ME) for 8-16 weeks before the race; Scott Johnston
 * has most athletes add ME in the last 10-16 weeks. Heavy loads (>= 85%
 * 1RM) improve running economy more than lighter ones or jumps alone
 * (Eihara et al. 2022), and heavy plus jumps improved economy late in a
 * 90 min run (Zanini et al.). The general phase is a ramp from the day
 * strength started (STRENGTH_RAMP), not a block. The week counts are this
 * design's assumption. Keyed on weeks to race, not plan weeks, so a plan
 * that is regenerated every week still moves through the blocks.
 */
export const ME_WEEKS = 12;

/** Assumption: the ramp to heavy, one focus per ramp level (whole weeks of
 * strength done, strengthRamp.ts): two each of 10-12, 8 and 6 reps,
 * getting heavier, then heavy from level 6. While it lasts it replaces the
 * heavy sessions. */
export const STRENGTH_RAMP: StrengthFocus[] = ["general", "general", "build", "build", "nearHeavy", "nearHeavy"];
const RAMPED: ReadonlySet<StrengthFocus> = new Set(["heavy", "heavyJumps", "maintenance", "deload"]);
export function rampedFocuses(focuses: StrengthFocus[], level: number): StrengthFocus[] {
  const step = STRENGTH_RAMP[Math.max(0, Math.floor(level))];
  return step ? focuses.map((f) => (RAMPED.has(f) ? step : f)) : focuses;
}

/** Assumption: minutes per session by focus, warm-up included, from the
 * sets, reps and rests in ui/plan/strengthCopy.ts (heavy sets take 2-3 min
 * rests, so heavy days run longest). */
export const STRENGTH_MINUTES: Record<StrengthFocus, number> = {
  general: 35, build: 40, nearHeavy: 40, heavy: 45, heavyJumps: 40, maintenance: 25, power: 25, circuit: 30, deload: 25, sharpen: 20,
};
/** Assumption (coaching convention, not fitted): about 40% of a threshold
 * run is work, 10-30 min, in reps that lengthen toward the race; the rest
 * is warm-up, the jogs back down and an easy finish. A rep is at most half
 * the work, so there are always at least two. */
export function thresholdReps(minutes: number, weeksToRace: number): { reps: number; repMinutes: number } {
  const work = Math.max(10, Math.min(30, Math.round((0.4 * minutes) / 5) * 5));
  const length = weeksToRace > 24 ? 3 : weeksToRace > 16 ? 4 : weeksToRace > 10 ? 5 : 6;
  const repMinutes = Math.min(length, Math.floor(work / 2));
  return { reps: Math.max(2, Math.floor(work / repMinutes)), repMinutes };
}

export type StrengthBlock = "heavy" | "me";
export function strengthBlockOf(weeksToRace: number): StrengthBlock {
  return weeksToRace > ME_WEEKS ? "heavy" : "me";
}

/** Assumption (user request, 2026-11-27): hill sprints once a week in
 * base, at the end of an easy run: 8-10 s near all-out up a steep hill,
 * walking back down 2-3 min between, so they train power and form with
 * little fatigue. Four at first, one more every two weeks of the plan, up
 * to eight; a common progression in ultra base plans, not a measured
 * dose. */
export const HILL_SPRINTS_START = 4;
export const HILL_SPRINTS_MAX = 8;
/** An easy run this long or longer has room for the sprints after a
 * proper warm-up. Assumption. */
const HILL_SPRINT_MIN_RUN_MINUTES = 30;

export function hillSprintCount(planWeek: number): number {
  return Math.min(HILL_SPRINTS_MAX, HILL_SPRINTS_START + Math.floor(Math.max(0, planWeek) / 2));
}

/** Assumption: the weighted hike's pack starts at 5% of body weight (iRunFar
 * on Johnston: beginners about 5%, elites 12-15%) and grows 1% every two
 * weeks of the ME block, capped at 10% (a 2023 study cited there found
 * more than 10% changed trail runners' biomechanics). */
export function hikePackPct(weeksToRace: number): number {
  const into = Math.max(0, ME_WEEKS - weeksToRace);
  return Math.min(10, 5 + Math.floor(into / 2));
}

/** Strength focus of each of the week's sessions, in day order. Uphill
 * Athlete does ME once a week, so a week with the hike doesn't also get
 * the gym circuit; one heavy set a week keeps strength (Spiering et al.
 * 2021). Nothing in race week, one short session in the taper week before
 * it, one in a deload, none in the easy weeks after a race. */
export function strengthFocuses(phase: Phase, block: StrengthBlock, count: number, hasHike: boolean): StrengthFocus[] {
  let list: StrengthFocus[];
  switch (phase) {
    case "race":
    case "recovery":
      return [];
    case "taper":
      list = ["sharpen"];
      break;
    case "maintenance":
      list = ["maintenance"];
      break;
    case "deload":
      list = ["deload"];
      break;
    default:
      list = block === "heavy" ? ["heavy", "heavyJumps"] : hasHike ? ["maintenance", "power"] : ["circuit", "maintenance"];
      return Array.from({ length: count }, (_, i) => list[i % list.length]);
  }
  return list.slice(0, Math.min(count, list.length));
}

/** Assumption: capped long runs at most this many days apart form one
 * progression; a longer gap (illness, a race, a break) starts it over.
 * Long enough for a deload between two long-run weeks. */
const STEADY_STREAK_GAP_DAYS = 28;
/** Assumptions: the steady block grows 10 min per earlier capped long run
 * in the streak, up to a third of the run and at most an hour, so the
 * first capped long run is all easy. */
const STEADY_STEP_MINUTES = 10;
const STEADY_MAX_SHARE = 1 / 3;
const STEADY_MAX_MINUTES = 60;
/** Assumption: race effort sits a quarter of the way from easy to
 * threshold density. For a long race it is at or below LT1, so the block
 * adds little load; its point is race-specific running on tired legs. */
const STEADY_DENSITY_SHARE = 0.25;

/**
 * Minutes of steady running in a long run of `minutes` on `day`, given the
 * days of earlier capped long runs (done or planned). Zero below the cap:
 * time on feet comes first, intensity only once time can't grow. The cap
 * is the week's: once the longest long run has been reached, the shorter
 * long runs between long-run weeks are at theirs too (per the user: with
 * the weekly hours full, their effort is what can still grow).
 */
/** Assumption: capped long runs this far apart still belong to one build
 * (long-run weeks come every 2-3 weeks, a deload adds one). */
const CAPPED_CHAIN_GAP_DAYS = 42;

/** The first day of the current run of capped long runs (`atCap`: the run
 * on `day` is one), each within CAPPED_CHAIN_GAP_DAYS of the next; Infinity
 * when the longest long run hasn't been reached lately. */
export function longestReachedOn(day: number, atCap: boolean, cappedDays: number[]): number {
  let first = atCap ? day : Infinity;
  let after = day;
  for (const d of cappedDays.filter((x) => x < day).sort((a, b) => b - a)) {
    if (after - d > CAPPED_CHAIN_GAP_DAYS) break;
    first = d;
    after = d;
  }
  return first;
}

export function steadyBlockMinutes(day: number, minutes: number, capMinutes: number, cappedDays: number[]): number {
  if (minutes < CAPPED_LONG_RUN_SHARE * capMinutes) return 0;
  let streak = 0;
  let after = day;
  for (const d of [...cappedDays].filter((x) => x < day).sort((a, b) => b - a)) {
    if (after - d > STEADY_STREAK_GAP_DAYS) break;
    streak++;
    after = d;
  }
  const block = Math.min(STEADY_STEP_MINUTES * streak, STEADY_MAX_SHARE * minutes, STEADY_MAX_MINUTES);
  return Math.floor(block / 5) * 5;
}

export const mondayOf = (day: number) => day - ((((day + 3) % 7) + 7) % 7); // 1970-01-01 was a Thursday

export function generatePlan(
  history: HistoryRun[],
  schedule: WeeklySchedule,
  race: GoalRace,
  today: number,
  options: PlanOptions,
): Plan {
  const ramp = options.rampPerWeek ?? 0.05;
  const deloadEvery = options.deloadEvery ?? 4;
  const deloadFactor = options.deloadFactor ?? 0.7;
  const strengthSessions = options.strengthSessions ?? 2;
  const strengthMinutes = options.strengthMinutes;
  const warnings: string[] = [];

  const recovering = race.day < today;
  const past = [...history].filter((r) => r.day < today).sort((a, b) => a.day - b.day);
  // Hill quantities credited up to each run's allowance (sessionGuard.ts),
  // so a run far past its limit doesn't raise the next ones.
  const raceDays = new Set([...(options.raceDays ?? []), ...(options.bRaces ?? []).map((b) => b.day)]);
  const { isRace, credited } = runReferences(past, raceDays);
  const firstDay = past[0]?.day ?? today;
  const planned: HistoryRun[] = [];
  // B races ahead: their load counts toward the chronic level after them,
  // but not toward the session guard's references (they're races).
  const plannedRaces: { day: number; mechanical: number }[] = [];
  const nonRace = () => [...credited.filter((_, i) => !isRace[i]), ...planned];
  // Long runs at the time cap so far, done then planned, for the steady
  // block's progression: at the longest (cappedDays), and at least at the
  // shorter weeks' cap (steadyDays), which count once the longest has
  // been reached.
  const cappedDays = past.filter((r, i) => !isRace[i] && r.movingMin >= CAPPED_LONG_RUN_SHARE * schedule.longRunMaxMinutes).map((r) => r.day);
  const normalLong = normalLongRunMinutes(schedule);
  const steadyDays = past.filter((r, i) => !isRace[i] && r.movingMin >= CAPPED_LONG_RUN_SHARE * normalLong).map((r) => r.day);

  // Daily mechanical series from the first run to `upTo` (exclusive),
  // history plus planned sessions, capped like the ledger.
  const chronicBefore = (upTo: number) => {
    const n = Math.max(0, upTo - firstDay);
    const daily = new Array<number>(n).fill(0);
    for (const r of [...past, ...planned, ...plannedRaces]) if (r.day >= firstDay && r.day < upTo) daily[r.day - firstDay] += r.mechanical;
    const c = ewma(capSpikes(daily), CHRONIC_TAU_DAYS);
    return { chronic: c.at(-1) ?? 0, acute: ewma(capSpikes(daily), ACUTE_TAU_DAYS).at(-1) ?? 0 };
  };

  // Recent races, for days off and recovery weeks: spikes against the
  // athlete's runs, confirmed races and the goal race (from its expected
  // time if it hasn't synced yet). The one whose recovery runs longest
  // sets it.
  const races = past.filter((r, i) => r.movingMin > 0 && (isRace[i] || raceDays.has(r.day))).map((r) => ({ day: r.day, movingMin: r.movingMin }));
  if (recovering && !races.some((r) => r.day === race.day)) races.push({ day: race.day, movingMin: race.expectedHours * 60 });
  // B races run but not synced yet: their recovery from the expected time.
  for (const b of options.bRaces ?? []) if (b.day < today && !races.some((r) => r.day === b.day)) races.push({ day: b.day, movingMin: b.expectedHours * 60 });
  const firstWeek = mondayOf(today) + (options.includeCurrentWeek ? 0 : 7);
  const raceWeek = mondayOf(race.day);
  let recoveryEasy = 0;
  let recoveryWeeksLeft = 0;
  let restUntil = -Infinity;
  for (const r of races) {
    const rec = recoveryWeeks(r.movingMin);
    const weeksSince = Math.floor((firstWeek - mondayOf(r.day)) / 7) - 1;
    const easy = Math.max(0, rec.easy - weeksSince);
    recoveryEasy = Math.max(recoveryEasy, easy);
    recoveryWeeksLeft = Math.max(recoveryWeeksLeft, easy + Math.max(0, rec.maintenance - Math.max(0, weeksSince - rec.easy)));
    restUntil = Math.max(restUntil, r.day + 1 + restDaysAfter(r.movingMin));
  }
  const recoveryMaintenance = recoveryWeeksLeft - recoveryEasy;
  if (recovering && recoveryWeeksLeft === 0) {
    return { status: "racePast", weeks: [], projectedChronicAtRace: 0, comparableRaces: [], budgetBindsFrom: null, warnings: [] };
  }

  const taper = taperFractions(race.expectedHours);
  // After the goal race, the plan is its recovery weeks only.
  const nWeeks = recovering ? recoveryWeeksLeft : Math.floor((raceWeek - firstWeek) / 7) + 1;
  if (nWeeks < 1) throw new Error("race is before the first plan week");
  if (nWeeks < taper.length + 1) warnings.push("Too few weeks before the race for a build; the plan is taper only.");
  const specificWeeks = 6;
  const season = recovering ? { weeks: new Map<number, BRaceWeek>(), conflicts: [] } : bRaceWeeks(options.bRaces ?? [], firstWeek, race.day, taper.length, today);

  const budgetPerWeek = schedule.weeklyMinutes;
  const weeks: PlanWeek[] = [];
  let buildCount = 0;
  let hillWeeksAhead = 0;
  let longRunCount = 0;
  let prevLongDay: number | null = null;
  // Long-run weeks (user idea, 2026-10-21): the long run is the most
  // race-specific session (time on feet, fuelling practice), so every
  // longRunWeekEvery-th build week it may reach the schedule's max while
  // the other runs shrink to keep the week within budget.
  const longRunWeekEvery = schedule.longRunWeekEvery ?? 2;
  let lastFullWeekMech = 0;
  // The first week grows from what was run the week before it, no more
  // than that week's own limit would have allowed: one level of the weekly
  // rule (10% over the week before that, or one run's allowance), not a
  // replay of every earlier week.
  type HillQ = "descentM" | "steepDescentM" | "climbM";
  const sumOf = (runs: HistoryRun[], q: HillQ) => runs.reduce((a, r) => a + r[q], 0);
  const creditedIn = (from: number) => credited.filter((r, i) => !isRace[i] && r.day >= from && r.day < from + 7);
  const weekBefore = creditedIn(firstWeek - 7);
  const allowBefore = sessionAllowance(referenceAt(credited.filter((_, i) => !isRace[i]), firstWeek - 7));
  // A lighter week just run (a deload, say) doesn't hold the first week
  // down: like a planned one (carry, below), it may return to the week
  // before's level.
  const seed = (q: HillQ) => {
    if (!weekBefore.length) return null;
    const twoBefore = sumOf(creditedIn(firstWeek - 14), q);
    return Math.max(Math.min(sumOf(weekBefore, q), DESCENT_WEEKLY_STEP * Math.max(twoBefore, allowBefore[q])), twoBefore / DESCENT_WEEKLY_STEP);
  };
  let lastWeekDescent: number | null = seed("descentM");
  let lastWeekSteep: number | null = seed("steepDescentM");
  let lastWeekClimb: number | null = seed("climbM");
  const lastBuildWeekHills: Record<HillQ, number> = { descentM: 0, steepDescentM: 0, climbM: 0 };
  for (const q of ["descentM", "steepDescentM", "climbM"] as const) lastBuildWeekHills[q] = DESCENT_WEEKLY_STEP * (seed(q) ?? 0);
  let budgetBindsFrom: number | null = null;

  for (let w = 0; w < nWeeks; w++) {
    const start = firstWeek + 7 * w;
    // Far from any race while recovering from the goal race.
    const weeksToRace = recovering ? Infinity : nWeeks - 1 - w;
    const { chronic } = chronicBefore(start);
    let phase: Phase;
    if (weeksToRace === 0) phase = "race";
    else if (weeksToRace < taper.length) phase = "taper";
    else if (w < recoveryEasy) phase = "recovery";
    else if (w < recoveryEasy + recoveryMaintenance) phase = "maintenance";
    else if (season.weeks.has(start)) phase = season.weeks.get(start)!.phase;
    else {
      buildCount++;
      phase = buildCount % deloadEvery === 0 ? "deload" : weeksToRace < taper.length + specificWeeks ? "specific" : "base";
    }
    // The week's B race, when it sets the week (its taper, race or recovery).
    const bWeek = season.weeks.get(start)?.phase === phase ? season.weeks.get(start) : undefined;
    if (bWeek?.phase === "race") buildCount = 0; // deloads count from the build after it
    const notes: string[] = [];
    const longRunWeek = (phase === "base" || phase === "specific") && ++longRunCount % longRunWeekEvery === 0 && longRunWeekEvery > 1;
    if (longRunWeek) notes.push("long-run week");
    const { slots: availability, longRunWeekday } = slotsForWeek(schedule, start, longRunWeek);
    let target: number;
    if (phase === "recovery") target = 0.5 * 7 * chronic;
    else if (phase === "maintenance") target = 7 * chronic;
    else if (phase === "deload") target = deloadFactor * (lastFullWeekMech || 7 * chronic);
    else if (bWeek?.fraction !== undefined) target = bWeek.fraction * (lastFullWeekMech || 7 * chronic);
    else if (phase === "taper" || phase === "race") {
      const k = phase === "race" ? taper.length - 1 : taper.length - 1 - weeksToRace;
      target = taper[Math.max(0, k)] * (lastFullWeekMech || 7 * chronic);
    } else {
      // Daily load x needed to raise the 42-day EWMA by ramp x chronic over
      // 7 days: c + 7 (x - c) / 42 = c (1 + ramp)  =>  x = c (1 + 6 ramp).
      target = 7 * chronic * (1 + (ramp * CHRONIC_TAU_DAYS) / 7);
    }
    // The current week (includeCurrentWeek): what's been run since Monday
    // counts against the week's target and budget, and only today onward
    // gets sessions.
    const doneThisWeek = past.filter((r) => r.day >= start && r.day < start + 7);
    const doneMinutes = doneThisWeek.reduce((a, r) => a + r.movingMin, 0);
    target = Math.max(0, target - doneThisWeek.reduce((a, r) => a + r.mechanical, 0));

    // Each session's allowance on its own day: a big run can age out of the
    // 30-day window between Monday and Saturday. Earlier sessions of the
    // same week aren't counted, which can only make it stricter.
    const runsSoFar = nonRace();
    const allowOn = (day: number) => sessionAllowance(referenceAt(runsSoFar, day));
    const caps = { descentM: Infinity, steepDescentM: Infinity, climbM: Infinity };
    // Hills per hour grow like the other hill limits: each build week
    // ahead plans as if the one before was run (user request, 2026-11-01).
    // At most HILLS_PER_HOUR_MAX_GROWTH over today's: without a ceiling
    // the per-run allowance (grown from the planned long runs) would put
    // a long run's descent into a 40-minute run.
    const hillStep = Math.min(HILLS_PER_HOUR_MAX_GROWTH, DESCENT_WEEKLY_STEP ** hillWeeksAhead);
    const weekOptions =
      hillStep === 1
        ? options
        : {
            ...options,
            maxDescentPerHour: options.maxDescentPerHour * hillStep,
            maxSteepDescentPerHour: options.maxSteepDescentPerHour * hillStep,
            maxClimbPerHour: (options.maxClimbPerHour ?? options.maxDescentPerHour) * hillStep,
          };
    if (phase === "base" || phase === "specific") hillWeeksAhead++;
    const sessions = planWeek(start, phase, target, referenceAt(runsSoFar, start), allowOn, availability, longRunWeekday, race, weekOptions, {
      caps,
      lastWeekDescent, lastWeekSteep, lastWeekClimb,
      doneDescentM: sumOf(doneThisWeek, "descentM"), doneSteepM: sumOf(doneThisWeek, "steepDescentM"), doneClimbM: sumOf(doneThisWeek, "climbM"),
      doneKinds: new Set(start === mondayOf(today) ? (options.doneThisWeek ?? []) : []),
      strengthSessions, strengthMinutes, budgetMinutes: Math.max(0, budgetPerWeek - doneMinutes), fromDay: today,
      prevLongDay, nextLongDay: start + 7 + (schedule.longRunWeekdayByWeek?.get(start + 7) ?? schedule.longRunWeekday),
      longRunCapMinutes: schedule.longRunMaxMinutes, cappedDays, steadyDays, weeksToRace,
      raceEffortShare: raceEffortShare(weeksToRace, taper.length + specificWeeks),
      strengthLevel: (options.strengthLevel ?? 0) + w, planWeek: (options.weeksSinceStart ?? 0) + w, restUntil,
      pins: schedule.sessionDaysFor?.(start) ?? {}, flatIntervals: schedule.flatIntervalsFor?.(start) ?? false,
      raceThisWeek: bWeek?.phase === "race" ? { name: bWeek.race.name, day: bWeek.race.day, expectedHours: bWeek.race.expectedHours, descentM: bWeek.race.descentM, steepDescentM: bWeek.race.steepDescentM } : race,
    });
    if (bWeek?.phase === "race") {
      const b = bWeek.race;
      // Assumption: a B race's load at race effort for a long race, the
      // long runs' steady-block density.
      plannedRaces.push({ day: b.day, mechanical: b.expectedHours * (options.easyDensity + STEADY_DENSITY_SHARE * (options.maxDensity - options.easyDensity)) });
      restUntil = Math.max(restUntil, b.day + 1 + restDaysAfter(b.expectedHours * 60));
    }
    const plannedMech = sessions.reduce((s, x) => s + x.mechanical, 0);
    const plannedMin = sessions
      .filter((x) => x.kind !== "race" && (x.kind !== "strength" || options.strengthCountsInBudget))
      .reduce((s, x) => s + x.minutes, 0);
    // Only a build week can bind: lighter weeks are short by design.
    const binds = (phase === "base" || phase === "specific") && plannedMech < target - 1e-6;
    if (binds) {
      notes.push(`budget binds: ${Math.round(plannedMech)} of ${Math.round(target)} load within ${Math.round(budgetPerWeek / 60 * 10) / 10} h`);
      if (budgetBindsFrom === null) budgetBindsFrom = start;
    }
    for (const s of sessions) {
      if (s.kind === "strength" || s.kind === "race") continue;
      planned.push({ day: s.day, movingMin: s.minutes, distanceKm: s.distanceKm, descentM: s.descentM, steepDescentM: s.steepDescentM, climbM: s.climbM, mechanical: s.mechanical });
    }
    if (phase === "base" || phase === "specific") lastFullWeekMech = plannedMech;
    const runs = sessions.filter((s) => s.kind !== "strength" && s.kind !== "race");
    // Including what was run earlier in the current week, but no more than
    // the week's limit: going over doesn't raise next week's.
    // After a lighter week the hills return to the last build week's level
    // (and grow from there the week after), rather than restarting from
    // the lighter week's.
    const build = phase === "base" || phase === "specific";
    const carry = (q: HillQ) => {
      const total = Math.min(caps[q], sumOf(doneThisWeek, q) + runs.reduce((s, x) => s + x[q], 0));
      if (build) lastBuildWeekHills[q] = total;
      return build ? total : Math.max(total, lastBuildWeekHills[q] / DESCENT_WEEKLY_STEP);
    };
    lastWeekDescent = carry("descentM");
    lastWeekSteep = carry("steepDescentM");
    lastWeekClimb = carry("climbM");
    const long = sessions.find((x) => x.kind === "long");
    prevLongDay = long?.day ?? null;
    if (long && long.minutes >= CAPPED_LONG_RUN_SHARE * schedule.longRunMaxMinutes) cappedDays.push(long.day);
    if (long && long.minutes >= CAPPED_LONG_RUN_SHARE * normalLong) steadyDays.push(long.day);
    weeks.push({
      start, phase, chronicAtStart: chronic, targetMechanical: target, plannedMechanical: plannedMech, plannedMinutes: plannedMin,
      budgetMinutes: budgetPerWeek, budgetBinds: binds, longRunWeek, sessions, notes,
      ...(restUntil > start ? { restUntil } : {}),
      ...(bWeek?.phase === "race" ? { restFrom: bWeek.race.day + 1 } : {}),
    });
  }

  if (recovering) {
    return { status: "recovering", weeks, projectedChronicAtRace: 0, comparableRaces: [], budgetBindsFrom, warnings };
  }
  if (options.carbs) {
    const fuelled = weeks.flatMap((w) => w.sessions).filter((x) => x.kind !== "race" && x.kind !== "strength" && x.minutes >= FUELLED_RUN_MINUTES);
    carbTargets(fuelled.length, options.carbs).forEach((g, k) => (fuelled[k].carbsGPerH = g));
    for (const x of weeks.flatMap((w) => w.sessions)) if (x.kind === "race") x.carbsGPerH = options.carbs.raceGPerH;
    const reached = fuelled.findIndex((x) => x.carbsGPerH === options.carbs!.raceGPerH);
    if (reached < 0) {
      warnings.push(`Long runs don't reach the race's planned ${options.carbs.raceGPerH} g/h of carbs before race day (last: ${fuelled.at(-1)?.carbsGPerH ?? "none"} g/h); start higher or plan more long runs.`);
    } else if (race.day - fuelled[reached].day < 28) {
      warnings.push(`The race's planned ${options.carbs.raceGPerH} g/h of carbs is first practised under 4 weeks before race day.`);
    }
  }
  const projectedChronicAtRace = chronicBefore(race.day).chronic;
  const longest = Math.max(0, ...weeks.flatMap((w) => w.sessions.filter((x) => x.kind === "long").map((x) => x.minutes)));
  if (longest < LONG_RUN_RACE_SHARE * race.expectedHours * 60) {
    warnings.push(
      `The longest planned run (${(longest / 60).toFixed(1)} h) is under ${Math.round(100 * LONG_RUN_RACE_SHARE)}% of the race's expected ${race.expectedHours} h; ` +
        "a longer weekend slot, or borrowing hours between weeks, would let it grow.",
    );
  }
  const comparableRaces = past
    .map((r, i) => ({ r, i }))
    .filter(({ r, i }) => isRace[i] && r.movingMin >= 0.5 * race.expectedHours * 60 && r.movingMin <= 2 * race.expectedHours * 60)
    .map(({ r }) => ({ day: r.day, movingMin: r.movingMin, chronicBefore: chronicOfHistory(past, firstDay, r.day) }));
  if (comparableRaces.length) {
    const best = Math.max(...comparableRaces.map((c) => c.chronicBefore));
    if (projectedChronicAtRace < 0.9 * best) {
      warnings.push(`Projected chronic load on race day (${projectedChronicAtRace.toFixed(0)}) is below the level before comparable past races (up to ${best.toFixed(0)}).`);
    }
  }
  const rampFrom = raceEffortLongRuns(race, schedule.longRunMaxMinutes) ? { raceEffortRampFrom: mondayOf(race.day) - 7 * (taper.length + specificWeeks + RACE_EFFORT_RAMP_WEEKS) } : {};
  return { status: "ok", weeks, projectedChronicAtRace, comparableRaces, budgetBindsFrom, ...rampFrom, warnings, ...(season.conflicts.length ? { raceConflicts: season.conflicts } : {}) };
}

function chronicOfHistory(runs: HistoryRun[], firstDay: number, upTo: number): number {
  const daily = new Array<number>(Math.max(0, upTo - firstDay)).fill(0);
  for (const r of runs) if (r.day >= firstDay && r.day < upTo) daily[r.day - firstDay] += r.mechanical;
  return ewma(capSpikes(daily), CHRONIC_TAU_DAYS).at(-1) ?? 0;
}

interface WeekState {
  /** Set by planWeek: the week's descent and climb limits, for the next
   * week's carry. */
  caps: { descentM: number; steepDescentM: number; climbM: number };
  lastWeekDescent: number | null;
  lastWeekSteep: number | null;
  lastWeekClimb: number | null;
  /** Already run this week (the current week only): it counts against the
   * week's descent and climb. */
  doneDescentM: number;
  doneSteepM: number;
  doneClimbM: number;
  /** PlanOptions.doneThisWeek, for the current week only. */
  doneKinds: ReadonlySet<SessionKind>;
  strengthSessions: number;
  strengthMinutes: number | undefined;
  /** The week's running budget, which the slots may add up to more than. */
  budgetMinutes: number;
  /** No session before this day (today, for the current week). */
  fromDay: number;
  /** Last week's long-run day and next week's planned one (absolute days),
   * so "the day after / before the long run" works across week ends. */
  prevLongDay: number | null;
  nextLongDay: number;
  longRunCapMinutes: number;
  cappedDays: number[];
  steadyDays: number[];
  weeksToRace: number;
  /** Race-effort long runs: how far from normal long-run effort to race
   * effort (raceEffortShare). */
  raceEffortShare: number;
  /** Level on the strength ramp this week. */
  strengthLevel: number;
  /** Weeks since the plan began (PlanOptions.weeksSinceStart), this one's. */
  planWeek: number;
  /** Nothing before this day: the days off after a race. */
  restUntil: number;
  /** WeeklySchedule.sessionDaysFor and flatIntervalsFor, this week's. */
  pins: SessionPins;
  flatIntervals: boolean;
  /** The race in this week, if any: the goal race or a B race. The goal
   * race (planWeek's `race`) still sets the long runs' effort and hills. */
  raceThisWeek: GoalRace;
}

/** Assumption: weekly descent and steep descent grow at most 10% a week
 * (from last week's, or from one session's allowance if that is more), the
 * same step as the session guard. */
const DESCENT_WEEKLY_STEP = 1.1;
/** Assumption, not fitted: the plan looks ahead to at most 50% more hills
 * per hour than the athlete runs now (planOptionsFromHistory's rates).
 * Re-plans start from what was actually run, so the ceiling moves up as
 * the athlete does. */
const HILLS_PER_HOUR_MAX_GROWTH = 1.5;
/** Assumption: a longest training run under this share of the race's
 * expected duration is worth a warning. */
const LONG_RUN_RACE_SHARE = 0.4;
/** Shortest run worth scheduling. */
const MIN_RUN_MINUTES = 25;
/** Assumption (common taper practice, not fitted): race week's runs are
 * short and easy, and there's no long run. Without it, race week's share
 * of a normal week lands on the few days before the race. */
const RACE_WEEK_RUN_MAX_MINUTES = 40;

function planWeek(
  start: number,
  phase: Phase,
  target: number,
  ref: RunReference,
  allowOn: (day: number) => RunReference,
  availability: AvailabilitySlot[],
  longRunWeekday: number,
  race: GoalRace,
  o: PlanOptions,
  state: WeekState,
): PlannedSession[] {
  const out: PlannedSession[] = [];
  const session = (day: number, kind: SessionKind, minutes: number, density: number): PlannedSession => ({
    day, kind, minutes, distanceKm: Math.min((minutes / 60) * o.speedKmh, allowOn(day).distanceKm), mechanical: (minutes / 60) * density, descentM: 0, steepDescentM: 0, climbM: 0,
    allowance: allowOn(day),
  });

  const weekRace = state.raceThisWeek;
  if (phase === "race") {
    out.push({ day: weekRace.day, kind: "race", minutes: weekRace.expectedHours * 60, distanceKm: 0, mechanical: 0, descentM: weekRace.descentM ?? 0, steepDescentM: weekRace.steepDescentM ?? 0, climbM: 0, raceName: weekRace.name, ...(weekRace === race ? {} : { bRace: true }) });
  }
  const weekSlots = availability.filter((s) => (phase !== "race" || start + s.weekday < weekRace.day - 1) && start + s.weekday >= state.restUntil);
  const slots = weekSlots
    .filter((s) => start + s.weekday >= state.fromDay)
    .sort((a, b) => (a.weekday === longRunWeekday ? -1 : b.weekday === longRunWeekday ? 1 : b.minutes - a.minutes));

  // Strength first: as many sessions as the phase wants (strengthFocuses),
  // never on the long-run day or the day before it, spread through the
  // week. Outside the budget (the default) it can go on any such day;
  // inside it, only on slot days, and it takes slot time. The focus of
  // each is set at the end, once it's known whether the week has a hike.
  // In the current week the days before today keep their sessions, so a
  // re-plan mid-week doesn't move them and a late one can still be matched
  // to its planned day (strengthDone.ts).
  const block = strengthBlockOf(state.weeksToRace);
  const isBuild = phase === "base" || phase === "specific";
  const hikeWeek = isBuild && block === "me";
  // Budgeted as if the hike might not fit (the gym circuit is the longer
  // option); the final focuses are set at the end.
  const focusesFor = (hike: boolean) => rampedFocuses(strengthFocuses(phase, block, state.strengthSessions, hike), state.strengthLevel);
  const budgetFocuses = focusesFor(false);
  const strengthCount = budgetFocuses.length;
  const minutesOf = (f: StrengthFocus) => state.strengthMinutes ?? STRENGTH_MINUTES[f];
  const dayBeforeNextLong = state.nextLongDay - 1 - start;
  const restDays = [0, 1, 2, 3, 4, 5, 6].filter((wd) => start + wd < state.restUntil);
  // The taper's one session goes early in the week, away from the race.
  const strengthWeekdays =
    phase === "taper"
      ? strengthDaysOf(weekSlots, longRunWeekday, 7, !!o.strengthCountsInBudget, [dayBeforeNextLong, ...restDays]).slice(0, strengthCount)
      : strengthDaysOf(weekSlots, longRunWeekday, strengthCount, !!o.strengthCountsInBudget, [...(dayBeforeNextLong >= 0 && dayBeforeNextLong < 7 ? [dayBeforeNextLong] : []), ...restDays]);
  const strengthSessions: PlannedSession[] = [];
  const budgetMinutesOn = new Map(strengthWeekdays.map((wd, i) => [wd, minutesOf(budgetFocuses[i])]));
  for (const wd of strengthWeekdays) {
    strengthSessions.push({ day: start + wd, kind: "strength", minutes: budgetMinutesOn.get(wd)!, distanceKm: 0, mechanical: 0, descentM: 0, steepDescentM: 0, climbM: 0 });
  }
  out.push(...strengthSessions);
  const free = new Map(slots.map((s) => [s.weekday, s.minutes - (o.strengthCountsInBudget ? (budgetMinutesOn.get(s.weekday) ?? 0) : 0)]));

  // Long run: as long as the guard and its slot allow, shorter in lighter
  // weeks.
  const lighter = phase === "recovery" ? 0.5 : phase === "deload" || phase === "maintenance" ? 0.75 : phase === "taper" || phase === "race" ? 0.6 : 1;
  const runs: PlannedSession[] = [];
  const longSlot = slots.find((s) => s.weekday === longRunWeekday);
  let remaining = target;
  // The week's running minutes never exceed the budget, even when a
  // long-run week lets the long run past its own slot.
  let weekLeft = state.budgetMinutes - (o.strengthCountsInBudget ? strengthSessions.filter((x) => x.day >= state.fromDay).reduce((a, x) => a + x.minutes, 0) : 0);
  if (longSlot && phase !== "race") {
    const allow = allowOn(start + longRunWeekday);
    // At race effort the long run covers ground at the race's speed, which
    // sizes its distance limit and its hills (below); on the way there, in
    // step with the effort, from the athlete's usual speed.
    const atRaceEffort = raceEffortLongRuns(race, state.longRunCapMinutes);
    const share = atRaceEffort ? state.raceEffortShare : 0;
    const speedKmh = race.distanceKm ? o.speedKmh + share * (race.distanceKm / race.expectedHours - o.speedKmh) : o.speedKmh;
    const maxByDistance = (allow.distanceKm / speedKmh) * 60;
    const minutes = Math.floor(Math.min(free.get(longRunWeekday)!, weekLeft, allow.movingMin, maxByDistance) * lighter);
    if (minutes >= MIN_RUN_MINUTES) {
      const s = session(start + longRunWeekday, "long", minutes, o.easyDensity);
      s.distanceKm = Math.min((minutes / 60) * speedKmh, allow.distanceKm);
      if (atRaceEffort) Object.assign(s, { raceEffort: true, raceEffortShare: Math.round(share * 100) / 100 });
      // Build weeks only: lighter weeks and the taper keep it all easy.
      // Once the longest long run has been reached (this one, or before),
      // each long run at its week's cap, counting those since.
      const weekCap = availability.find((x) => x.weekday === longRunWeekday)?.minutes ?? state.longRunCapMinutes;
      const reached = longestReachedOn(s.day, minutes >= CAPPED_LONG_RUN_SHARE * state.longRunCapMinutes, state.cappedDays);
      const steady =
        (phase === "base" || phase === "specific") && Number.isFinite(reached)
          ? steadyBlockMinutes(s.day, minutes, weekCap, state.steadyDays.filter((d) => d >= reached))
          : 0;
      if (steady > 0) {
        s.steadyMinutes = steady;
        s.mechanical += (steady / 60) * STEADY_DENSITY_SHARE * (o.maxDensity - o.easyDensity);
      }
      runs.push(s);
      remaining -= s.mechanical;
      weekLeft -= minutes;
      free.set(longRunWeekday, 0);
    }
  }
  // Other runs: the minutes the target still needs (at easy density, at
  // most what the budget has left), split evenly over the other run days,
  // using fewer days when an even split would make runs too short. A run
  // that hits its day's cap leaves its share to the others.
  const others = slots.filter((x) => x.weekday !== longRunWeekday);
  const capOf = (slot: AvailabilitySlot) => {
    const allow = allowOn(start + slot.weekday);
    return Math.min(free.get(slot.weekday) ?? 0, allow.movingMin, (allow.distanceKm / o.speedKmh) * 60, phase === "race" ? RACE_WEEK_RUN_MAX_MINUTES : Infinity);
  };
  let wanted = Math.max(0, Math.min(weekLeft, (remaining / o.easyDensity) * 60));
  let use = others.length;
  while (use > 1 && wanted / use < MIN_RUN_MINUTES) use--;
  const chosen = others.slice(0, use);
  const minutesFor = new Map<number, number>();
  let open = chosen.filter((x) => capOf(x) > 0);
  while (open.length && wanted > 1e-9) {
    const share = wanted / open.length;
    const capped = open.filter((x) => capOf(x) - (minutesFor.get(x.weekday) ?? 0) <= share);
    if (!capped.length) {
      for (const x of open) minutesFor.set(x.weekday, (minutesFor.get(x.weekday) ?? 0) + share);
      wanted = 0;
      break;
    }
    for (const x of capped) {
      wanted -= capOf(x) - (minutesFor.get(x.weekday) ?? 0);
      minutesFor.set(x.weekday, capOf(x));
    }
    open = open.filter((x) => !capped.includes(x));
  }
  for (const slot of chosen) {
    const minutes = Math.floor(minutesFor.get(slot.weekday) ?? 0);
    if (minutes < MIN_RUN_MINUTES) continue;
    const s = session(start + slot.weekday, "easy", minutes, o.easyDensity);
    runs.push(s);
    remaining -= s.mechanical;
    weekLeft -= minutes;
  }
  let hasHike = false;
  if (isBuild) {
    // One quality session per build week (intensity holds fitness when
    // volume is capped), not the day after the long run, and preferably
    // not the day after strength; in the specific phase one other easy run
    // becomes a descent session (hillier route, easy effort, so easy
    // density); in the ME block one more becomes a weighted uphill hike
    // (time on feet, easy breathing, so easy density), preferably not the
    // day before or after the long run, then not on a strength day. A week short of runs drops the hike first,
    // then the descent. One already run this week isn't planned again.
    // A session the athlete pinned to a day (state.pins) goes there, even
    // the day after the long run: their call. The others keep off the
    // pinned days where they can.
    const afterLong = new Set([start + longRunWeekday + 1, (state.prevLongDay ?? -Infinity) + 1]);
    const afterStrength = new Set(strengthSessions.map((x) => x.day + 1));
    const easy = runs.filter((r) => r.kind === "easy").sort((a, b) => b.minutes - a.minutes);
    const wants: MovableSession[] = [
      ...(state.doneKinds.has("quality") ? [] : ["quality" as const]),
      ...(phase === "specific" && !state.doneKinds.has("descent") ? ["descent" as const] : []),
      ...(hikeWeek && !state.doneKinds.has("hike") ? ["hike" as const] : []),
      ...(phase === "base" ? ["hillSprints" as const] : []),
    ];
    const reserved = new Set(wants.map((k) => state.pins[k]).filter((wd) => wd !== undefined).map((wd) => start + wd!));
    const isOpen = (r: PlannedSession) => r.kind === "easy" && !r.hillSprints;
    const pinned = (k: MovableSession, ok: (r: PlannedSession) => boolean = () => true) => {
      const wd = state.pins[k];
      return wd === undefined ? undefined : easy.find((r) => r.day === start + wd && isOpen(r) && ok(r));
    };
    const auto = (list: PlannedSession[], choose: (l: PlannedSession[]) => PlannedSession | undefined) =>
      choose(list.filter((r) => isOpen(r) && !reserved.has(r.day))) ?? choose(list.filter(isOpen));
    const qualityOk = easy.filter((r) => !afterLong.has(r.day));
    const quality = wants.includes("quality") ? (pinned("quality") ?? auto(qualityOk, (l) => l.find((r) => !afterStrength.has(r.day)) ?? l[0])) : undefined;
    if (quality) {
      quality.kind = "quality";
      quality.mechanical = (quality.minutes / 60) * o.maxDensity;
      Object.assign(quality, thresholdReps(quality.minutes, state.weeksToRace));
      if (state.flatIntervals) quality.flat = true;
    }
    const descent = wants.includes("descent") ? (pinned("descent") ?? auto(easy, (l) => l[0])) : undefined;
    if (descent) descent.kind = "descent";
    if (wants.includes("hike")) {
      const strengthDays = new Set(strengthSessions.map((x) => x.day));
      const nearLong = new Set([state.nextLongDay - 1, start + longRunWeekday - 1, ...afterLong]);
      const hike =
        pinned("hike") ??
        auto(easy, (left) => {
          const awayFromLong = left.filter((r) => !nearLong.has(r.day));
          return awayFromLong.find((r) => !strengthDays.has(r.day)) ?? awayFromLong[0] ?? left.find((r) => !strengthDays.has(r.day)) ?? left[0];
        });
      if (hike) {
        hike.kind = "hike";
        hike.packPct = hikePackPct(state.weeksToRace);
        hasHike = true;
      }
    }
    // Base: hill sprints at the end of one easy run, preferably not next
    // to the uphill intervals or the day before the long run.
    if (wants.includes("hillSprints")) {
      const long = (r: PlannedSession) => r.minutes >= HILL_SPRINT_MIN_RUN_MINUTES;
      const nearHard = new Set([state.nextLongDay - 1, start + longRunWeekday - 1, ...(quality ? [quality.day - 1, quality.day + 1] : [])]);
      const sprints = pinned("hillSprints", long) ?? auto(easy.filter(long), (l) => l.find((r) => !nearHard.has(r.day)) ?? l[0]);
      if (sprints) sprints.hillSprints = hillSprintCount(state.planWeek);
    }
  }
  const focuses = focusesFor(hasHike);
  // Within the budgeted minutes: a hike week's focuses are never longer.
  strengthSessions.forEach((x, i) => {
    x.strengthFocus = focuses[i];
    x.minutes = Math.min(x.minutes, minutesOf(focuses[i]));
  });

  // Descent and climb: progress each week's total from last week's (or the
  // reference) by at most 10%, each session within its own allowances. A
  // run's climb is its descent (a route returns to its start), so both
  // limits bound it.
  const weekAllow = allowOn(start);
  const weekDescentCap = state.lastWeekDescent === null ? 2 * ref.descentM : DESCENT_WEEKLY_STEP * Math.max(state.lastWeekDescent, weekAllow.descentM);
  const weekSteepCap = state.lastWeekSteep === null ? 2 * ref.steepDescentM : DESCENT_WEEKLY_STEP * Math.max(state.lastWeekSteep, weekAllow.steepDescentM);
  const weekClimbCap = state.lastWeekClimb === null ? 2 * ref.climbM : DESCENT_WEEKLY_STEP * Math.max(state.lastWeekClimb, weekAllow.climbM);
  let descentLeft = phase === "recovery" ? 0 : weekDescentCap * lighter - state.doneDescentM;
  let steepLeft = phase === "recovery" ? 0 : weekSteepCap * lighter - state.doneSteepM;
  let climbLeft = phase === "recovery" ? 0 : weekClimbCap * lighter - state.doneClimbM;
  const maxClimbPerHour = o.maxClimbPerHour ?? o.maxDescentPerHour;
  state.caps.descentM = phase === "recovery" ? 0 : weekDescentCap * lighter;
  state.caps.steepDescentM = phase === "recovery" ? 0 : weekSteepCap * lighter;
  state.caps.climbM = phase === "recovery" ? 0 : weekClimbCap * lighter;
  const raceHillsKnown = race.descentM !== undefined && !!race.distanceKm;
  const order = [...runs].sort((a, b) => rank(a.kind, raceHillsKnown) - rank(b.kind, raceHillsKnown));
  // The hike's share is set aside first, so the descent session and the
  // long run can't use up the week's climb before it.
  const hikeRun = runs.find((r) => r.kind === "hike");
  let hikeClimb = 0;
  let hikeDescent = 0;
  if (hikeRun) {
    const allow = allowOn(hikeRun.day);
    hikeClimb = Math.max(0, Math.min(climbLeft * HIKE_CLIMB_SHARE, allow.climbM, HIKE_CLIMB_PER_HOUR * (hikeRun.minutes / 60)));
    hikeDescent = Math.max(0, Math.min(hikeClimb, descentLeft * HIKE_CLIMB_SHARE, allow.descentM));
    climbLeft -= hikeClimb;
    descentLeft -= hikeDescent;
  }
  for (const r of order) {
    const hours = r.minutes / 60;
    const allow = allowOn(r.day);
    // Flat intervals (a track): no hills.
    if (r.flat) continue;
    if (r.kind === "hike") {
      // Climb first, topped up from what the other runs left; outdoors you
      // run back down, as far as the descent limits allow (the rest on a
      // treadmill or stair machine).
      r.climbM = Math.max(0, Math.min(hikeClimb + climbLeft, allow.climbM, HIKE_CLIMB_PER_HOUR * hours));
      climbLeft -= r.climbM - hikeClimb;
      r.descentM = Math.max(0, Math.min(r.climbM, hikeDescent + descentLeft, allow.descentM));
      descentLeft -= r.descentM - hikeDescent;
      r.steepDescentM = 0;
      continue;
    }
    // Uphill intervals climb as fast as a descent session descends: the
    // reps are the climb, the jogs back down its descent. The long run
    // takes the race's hills per km where the course is known, so it's
    // like the race; its extra goes to the other runs.
    const raceHills = r.kind === "long" && raceHillsKnown ? r.distanceKm / race.distanceKm! : null;
    const perHour = r.kind === "descent" || r.kind === "quality" || raceHills !== null ? 1 : r.kind === "long" ? 0.6 : 0.3;
    r.descentM = Math.max(0, Math.min(descentLeft, climbLeft, allow.descentM, allow.climbM, perHour * o.maxDescentPerHour * hours, perHour * maxClimbPerHour * hours, raceHills === null ? Infinity : raceHills * race.descentM!));
    r.climbM = r.descentM;
    r.steepDescentM = Math.max(0, Math.min(steepLeft, allow.steepDescentM, r.descentM, perHour * o.maxSteepDescentPerHour * hours, raceHills === null || race.steepDescentM === undefined ? Infinity : raceHills * race.steepDescentM));
    descentLeft -= r.descentM;
    climbLeft -= r.climbM;
    steepLeft -= r.steepDescentM;
  }
  return [...out, ...runs].sort((a, b) => a.day - b.day);
}

/** `count` weekdays for strength, avoiding the long-run day and the day
 * before it, as far apart as possible (preferring days with a run slot,
 * so strength can follow an easy run). */
export function strengthDaysOf(
  slots: AvailabilitySlot[],
  longRunWeekday: number,
  count: number,
  slotDaysOnly: boolean,
  alsoBlocked: number[] = [],
): number[] {
  const blocked = new Set([longRunWeekday, (longRunWeekday + 6) % 7, ...alsoBlocked]);
  const slotDays = new Set(slots.map((x) => x.weekday));
  const candidates = [0, 1, 2, 3, 4, 5, 6].filter((d) => !blocked.has(d) && (!slotDaysOnly || slotDays.has(d)));
  const chosen: number[] = [];
  const gap = (d: number) => (chosen.length ? Math.min(...chosen.map((c) => Math.min((d - c + 7) % 7, (c - d + 7) % 7))) : 0);
  while (chosen.length < count && chosen.length < candidates.length) {
    const next = candidates
      .filter((d) => !chosen.includes(d))
      .sort((a, b) => gap(b) - gap(a) || Number(slotDays.has(b)) - Number(slotDays.has(a)) || a - b)[0];
    chosen.push(next);
  }
  return chosen.sort((a, b) => a - b);
}

// The hike after the long run, so the long run keeps its hills; the
// uphill intervals between them, ahead of the easy runs. A long run held
// to the race's hills per km goes first: it's the most race-like session,
// and the descent session takes the rest.
const rank = (k: SessionKind, raceHillsLong: boolean) =>
  k === "long" && raceHillsLong ? -1 : k === "descent" ? 0 : k === "long" ? 1 : k === "quality" ? 2 : k === "hike" ? 3 : 4;

/** Assumption, not measured: climb per hour of a weighted hike with
 * repeats (steep climbing, then running back down, most of the time
 * climbing). The per-run and weekly climb limits usually bind first. */
export const HIKE_CLIMB_PER_HOUR = 500;
/** Assumption: the share of the week's climb and descent set aside for the
 * hike before the other runs take theirs. */
export const HIKE_CLIMB_SHARE = 0.4;

