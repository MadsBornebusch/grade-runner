// Plain-language copy for the plan (UX spec §4). The UI never shows the
// model's words: "chronic", "load", "mechanical", "guard".
import type { Phase, PlannedSession, RaceConflict, SessionKind } from "../../plan/planGenerator";
import { dateOfDayNumber } from "../../plan/historyFromRuns";
import { raceEffortBand, type HrRange, type IntensityTargets } from "./intensity";

export const PHASE_LABEL: Record<Phase, string> = {
  recovery: "Recover",
  maintenance: "Hold",
  base: "Build",
  specific: "Race prep",
  deload: "Easy week",
  taper: "Taper",
  race: "Race",
};

export const PHASE_EXPLAINER: Record<Phase, string> = {
  recovery: "Easy running after your race. Let your legs come back.",
  maintenance: "Keep what you have before building again.",
  base: "A little more than last week.",
  specific: "Like Build, plus a downhill run each week for the race's descents.",
  deload: "Less running this week, so the last weeks sink in.",
  taper: "Less running, same sharpness. You'll feel fresh on race day.",
  race: "Race week. Short, easy runs and rest.",
};

export const KIND_TITLE: Record<SessionKind, string> = {
  long: "Long run",
  easy: "Easy run",
  quality: "Threshold run",
  descent: "Downhill run",
  hike: "Weighted hike",
  strength: "Strength",
  race: "Race day",
};

/** Threshold runs with this much climb are uphill intervals. */
export const UPHILL_REPS_MIN_CLIMB_M = 50;
const uphillReps = (s: PlannedSession) => s.kind === "quality" && !!s.reps && !s.flat && s.climbM >= UPHILL_REPS_MIN_CLIMB_M;

/** The session's name: KIND_TITLE, except threshold runs set uphill or
 * flat and an easy run with hill sprints. */
export const sessionTitle = (s: PlannedSession) =>
  s.kind === "race" && s.raceName ? s.raceName : uphillReps(s) ? "Uphill intervals" : s.kind === "quality" && s.flat ? "Flat intervals" : s.kind === "easy" && s.hillSprints ? `${KIND_TITLE.easy} + hill sprints` : KIND_TITLE[s.kind];

/** "5 × 3 min uphill", or null for a session without reps. */
export function repsLine(s: PlannedSession): string | null {
  if (s.kind !== "quality" || !s.reps || !s.repMinutes) return null;
  return `${s.reps} × ${s.repMinutes} min${uphillReps(s) ? " uphill" : ""}`;
}

const NO_TARGETS: IntensityTargets = { easyMaxHr: null, steady: null, race: null, longRun: null, quality: null, raceAtLt1: false };

const bpm = (lo: number, hi: number) => `${lo}–${hi} bpm`;

/** A race-effort long run's band, and whether it's still on the way up to
 * race effort (intensity.ts's raceEffortBand). */
function raceEffortOf(s: PlannedSession, t: IntensityTargets): { band: HrRange | null; ramping: boolean; label: string } {
  const band = raceEffortBand(t, s.raceEffortShare ?? 1);
  const ramping = !!band && !!t.race && band.hi < t.race.hi;
  return { band, ramping, label: ramping ? "Toward race effort" : "Race effort" };
}

/** Short effort label for a session card; null where the kind says it all. */
export function effortChip(s: PlannedSession, t: IntensityTargets): string | null {
  if (s.kind === "long") {
    if (s.raceEffort && !s.steadyMinutes) {
      const { band, label } = raceEffortOf(s, t);
      return `${label}${band ? ` · ${bpm(band.lo, band.hi)}` : ""}`;
    }
    if (s.steadyMinutes) return `${s.steadyMinutes} min steady${t.steady ? ` · ${bpm(t.steady.lo, t.steady.hi)}` : ""}`;
    return t.easyMaxHr ? `Easy · under ${t.easyMaxHr} bpm` : "Easy";
  }
  if (s.kind === "quality") return t.quality ? bpm(t.quality.lo, t.quality.hi) : "Comfortably hard";
  if (s.kind === "easy" && s.hillSprints) return `${s.hillSprints} × 8–10 s sprints`;
  return null;
}

/** The effort line of a session's detail sheet. */
export function effortDetail(s: PlannedSession, t: IntensityTargets): string | null {
  const easy = t.easyMaxHr ? `Easy, under ${t.easyMaxHr} bpm` : "Easy, conversational";
  switch (s.kind) {
    case "easy":
      return s.hillSprints ? `${easy}, then ${s.hillSprints} × 8–10 s hill sprints` : easy;
    case "descent":
      return easy;
    case "hike":
      return "Legs burn, breathing stays easy";
    case "long":
      if (s.raceEffort) {
        const { band, label } = raceEffortOf(s, t);
        const race = band ? `${label}, ${bpm(band.lo, band.hi)}` : label;
        return s.steadyMinutes ? `${race}, with ${s.steadyMinutes} min steady${t.steady ? ` at ${bpm(t.steady.lo, t.steady.hi)}` : ""}` : race;
      }
      return s.steadyMinutes
        ? `${easy}, with ${s.steadyMinutes} min steady${t.steady ? ` at ${bpm(t.steady.lo, t.steady.hi)}` : " at race effort"}`
        : easy;
    case "quality":
      return t.quality ? `Around LT2, ${bpm(t.quality.lo, t.quality.hi)}` : "Comfortably hard, around your 1-hour race effort";
    default:
      return null;
  }
}

export function howToRun(s: PlannedSession, raceName: string, strengthCounts: boolean, t: IntensityTargets = NO_TARGETS, bodyMassKg?: number): string {
  const under = t.easyMaxHr ? ` (under ${t.easyMaxHr} bpm)` : "";
  switch (s.kind) {
    case "easy":
      if (s.hillSprints) {
        return (
          `Relaxed${under}, then at the end ${s.hillSprints} hill sprints: 8–10 s up a steep hill, close to all-out but smooth and tall, ` +
          `driving the knees and arms. Walk back down and rest 2–3 min, so each one is as fast as the first. ` +
          `They build power and form without tiring you. Stop early if one feels slower or anything twinges.`
        );
      }
      return `Relaxed${under}. You can talk in full sentences.`;
    case "long": {
      const carbs = s.carbsGPerH ? ` Take carbs from the first 20 min, a little every 20 min: ${s.carbsGPerH} g/h today.` : "";
      if (s.raceEffort) {
        const { band, ramping } = raceEffortOf(s, t);
        const range = band ? ` (${bpm(band.lo, band.hi)})` : "";
        // On the way up: this week's step, and where it's heading.
        const toward = ramping && t.race ? `, a step from your usual long runs toward race effort (${bpm(t.race.lo, t.race.hi)})` : "";
        const effort = ramping && band ? `At ${bpm(band.lo, band.hi)}` : `At race effort${range}`;
        const hills = s.descentM >= 50 ? ` The hills match the race's per km: about ${tens(s.descentM)} m of descent.` : "";
        if (s.steadyMinutes) {
          const steady = t.steady ? ` (${bpm(t.steady.lo, t.steady.hi)})` : "";
          return (
            `${effort}${toward} for the first ${formatMinutes(s.minutes - s.steadyMinutes - 15)}: walk the climbs you'd walk in ${raceName} and run the downhills controlled. ` +
            `Then ${s.steadyMinutes} min steady${steady}, a notch harder, short sentences only, and about 15 min easy to finish. ` +
            `Your long runs are at their time cap, so they grow in effort now, not time. Skip the steady part if you slept badly or feel off.${hills}${carbs}`
          );
        }
        return (
          (ramping
            ? `${effort} the whole way${toward}, which the long runs reach as ${raceName} nears. Walk the climbs you'd walk there and run the downhills controlled. `
            : `At race effort the whole way${range}: the effort you'd hold for all of ${raceName}. Walk the climbs you'd walk there and run the downhills controlled. `) +
          `Heart rate creeps up over hours, so slow down to stay in range rather than hold a pace.${hills}${carbs}`
        );
      }
      if (!s.steadyMinutes) {
        return `Easy and steady${under}, walk the steep climbs. On a long run heart rate creeps up, so treat it as a ceiling: slow down rather than push to stay in range.${carbs}`;
      }
      const range = t.steady ? `, ${bpm(t.steady.lo, t.steady.hi)}` : "";
      const effort = t.raceAtLt1 ? "steady, just under the top of easy" : "race effort";
      return (
        `Easy${under} for the first ${formatMinutes(s.minutes - s.steadyMinutes - 15)}, then ${s.steadyMinutes} min ${effort}${range}: ` +
        `steady, short sentences only. Finish with about 15 min easy. Your long runs are at their time cap, so they grow in effort now, not time: ` +
        `running race effort on tired legs is what the race asks for. Keep it all easy if you slept badly or feel off.${carbs}`
      );
    }
    case "quality": {
      const range = t.quality ? ` (${bpm(t.quality.lo, t.quality.hi)})` : "";
      if (uphillReps(s)) {
        // The climb is a ceiling, like the hike's: a real hill often gives
        // more than the week's hills leave, and flat at the same heart rate
        // trains the same thing.
        return (
          `Warm up easy, then ${s.reps} × ${s.repMinutes} min uphill${range}, comfortably hard, around your 1-hour race effort. ` +
          `Jog back down easy between them. A steady 5–10% climb works best. Climb about ${tens(s.climbM)} m in total; ` +
          `if your hill gives more, do the last reps on the flat at the same heart rate. All flat is fine too: the heart rate is what counts.`
        );
      }
      if (s.reps && s.repMinutes) {
        const where = s.flat ? " A track or any flat stretch works." : "";
        return `Warm up easy, then ${s.reps} × ${s.repMinutes} min comfortably hard${range}, around your 1-hour race effort, with 2 min easy jogging between. Easy to finish.${where}`;
      }
      // About half the run at threshold, 10-30 min, inside a warm-up and
      // an easy finish.
      const hard = Math.max(10, Math.min(30, Math.round(s.minutes / 2 / 5) * 5));
      return `Warm up easy, then ${hard} min comfortably hard${t.quality ? ` (${bpm(t.quality.lo, t.quality.hi)})` : ""}, around your 1-hour race effort, then easy to finish. One block or two with a short jog between.`;
    }
    case "descent":
      return `A hilly route with about ${Math.round(s.descentM / 10) * 10} m of descent, easy effort on the climbs${under}. Run the downhills controlled; it trains your legs for the race's descents.`;
    case "hike": {
      const pct = s.packPct ?? 5;
      const kg = bodyMassKg ? `, about ${Math.round((bodyMassKg * pct) / 100)} kg` : "";
      const climb = tens(s.climbM);
      const down = tens(s.descentM);
      const stop =
        climb >= 50
          ? ` Climb about ${climb} m in total, then stop, even if there's time left: more than that is a bigger step than your legs are ready for.` +
            (down < climb - 20 ? ` Run down only about ${down} m of it; walk down the rest, or do the rest on a treadmill or stair machine.` : "")
          : "";
      return (
        `Hike the steepest climb you have (15–30%) with a pack of ${pct}% of your body weight${kg}: water works well. ` +
        `At the top, pour it out and run down easy, refill at the bottom and go again, as many times as the time allows; most of it should be climbing. ` +
        `A treadmill at full incline or a stair machine works too. Your legs should give out before your breathing does; ` +
        `if you're panting, slow down or find a steeper slope.${stop} Log it as a hike or a run on Strava: either counts.`
      );
    }
    case "strength":
      return `${Math.round(s.minutes)} min legs and core. ${strengthCounts ? "Counted in your hours." : "Not counted in your running hours."}`;
    case "race":
      return s.bRace
        ? `${s.raceName}, a B race: race it, and practise your fuelling. Days off and easy running follow, then the build to ${raceName} picks up again.`
        : `${s.raceName ?? raceName}. See your race plan.`;
  }
}

/** "50 min", "2 h 30", "2 h". */
export function formatMinutes(min: number): string {
  const m = Math.round(min / 5) * 5;
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${String(r).padStart(2, "0")}` : `${h} h`;
}

/** Exact minutes for done runs: "1 h 42", "48 min". */
export function formatMinutesExact(min: number): string {
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
}

/** The session's distance line. When the speed estimate comes near the
 * per-run limit (the allowance), the limit is the real cap: "or 23 km,
 * whichever comes first". Otherwise the estimate: "about 8 km". */
export function distanceLine(s: PlannedSession): string {
  const limit = s.allowance?.distanceKm;
  if (limit && s.distanceKm >= 0.8 * limit) return `or ${Math.round(limit)} km, whichever comes first`;
  return `about ${Math.round(s.distanceKm)} km`;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const WEEKDAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const WEEKDAY_LETTER = ["M", "T", "W", "T", "F", "S", "S"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 0 = Monday. */
export const weekdayOf = (day: number) => (((day + 3) % 7) + 7) % 7;
export const dayName = (day: number) => WEEKDAYS[weekdayOf(day)];
export function shortDate(day: number): string {
  const [, m, d] = dateOfDayNumber(day).split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}
const tens = (m: number) => Math.round(m / 10) * 10;

/** "300 m up and down", or "300 m up · 250 m down" when they differ. */
export function climbDescentText(climbM: number, descentM: number): string {
  return tens(climbM) === tens(descentM) ? `${tens(descentM)} m up and down` : `${tens(climbM)} m up · ${tens(descentM)} m down`;
}

export const dayLabel = (day: number) => `${dayName(day)} ${shortDate(day)}`;

/** Why a B race doesn't fit as asked (planGenerator.ts RaceConflict). */
export function raceConflictText(c: RaceConflict, goalName: string): string {
  const name = `${c.name} (${shortDate(c.day)})`;
  switch (c.issue) {
    case "inGoalTaper":
      return `${name} falls in the taper for ${goalName}, so it isn't in your plan. Run it easy, or skip it.`;
    case "afterGoal":
      return `${name} is after ${goalName}, so it isn't in this plan.`;
    case "intoGoalTaper":
      return `${name} is too close to ${goalName}: you'd still be recovering when the taper starts, with no build in between. Consider running it easy, as a training run.`;
    case "littleBuild":
      return `${name} leaves only ${c.buildWeeks} build week${c.buildWeeks === 1 ? "" : "s"} between recovering from it and the taper for ${goalName}.`;
    case "overlap":
      return `${name} is too soon after ${c.other}: its taper starts before you've recovered.`;
  }
}
