import { useMemo, useState } from "react";
import { toggleSessionDone, useSessionDone } from "../plan/useSessionDone";
import { intensityTargets } from "../plan/intensity";
import { dateOfDayNumber, dayNumberOf } from "../../plan/historyFromRuns";
import { mondayOf, type PlannedSession } from "../../plan/planGenerator";
import { expectedHoursOf, planSettingsStore } from "../../storage/planSettings";
import type { FormInputs } from "../formInputs";
import { MoveLongRunSheet } from "../plan/MoveLongRunSheet";
import { longRunMove, sessionControls } from "../plan/sessionMoves";
import { sessionPinsAt } from "../../plan/planFromSettings";
import { PlanEmptyState } from "../plan/PlanEmptyState";
import { weeksWithLog } from "../../plan/planLog";
import { planLogStore } from "../../storage/planLog";
import { PlanOverview } from "../plan/PlanOverview";
import { ScheduleEditor } from "../plan/ScheduleEditor";
import { SessionSheet } from "../plan/SessionSheet";
import { WeekView } from "../plan/WeekView";
import { weekdayOf } from "../plan/planCopy";
import type { TabId } from "../useHashRoute";
import type { PlanState } from "../usePlan";

interface ScheduleTabProps {
  plan: PlanState;
  formInputs: FormInputs;
  rest: string[];
  navigate: (tab: TabId, ...rest: string[]) => void;
}

/** #/schedule (this week), #/schedule/week/YYYY-MM-DD, #/schedule/plan
 * (all weeks), #/schedule/edit (your week). #/schedule/progress is App.tsx's. */
export function ScheduleTab({ plan, formInputs, rest, navigate }: ScheduleTabProps) {
  const settings = planSettingsStore.use();
  const log = planLogStore.use();
  // Past weeks and days as they were planned, then the plan's.
  const logged = useMemo(() => (plan.snapshot ? weeksWithLog(log, plan.snapshot) : undefined), [log, plan.snapshot]);
  // Done strength and hikes on the day they were done.
  const { weeks, doneOf } = useSessionDone(logged);
  const [openSession, setOpenSession] = useState<PlannedSession | null>(null);
  const [moving, setMoving] = useState<number | null>(null);
  const race = settings.goalRace;
  const hours = race ? expectedHoursOf(race) : null;
  const targets = useMemo(() => intensityTargets(formInputs, race?.raceEffortWPerKg, plan.longRunHr), [formInputs, race?.raceEffortWPerKg, plan.longRunHr]);

  if (rest[0] === "edit") {
    return (
      <>
        <h1 className="screen-title">Your week</h1>
        <ScheduleEditor
          schedule={settings.schedule}
          pins={sessionPinsAt(settings, mondayOf(plan.today))}
          expectedHours={hours}
          onSave={(schedule) => {
            planSettingsStore.set((s) => ({ ...s, schedule }));
            navigate("schedule");
          }}
          onCancel={() => navigate("schedule")}
        />
      </>
    );
  }

  const empty = <PlanEmptyState plan={plan} raceName={race?.name} navigate={navigate} />;
  if (plan.blocker || !plan.history || !plan.snapshot) {
    return (
      <>
        <h1 className="screen-title">Schedule</h1>
        {empty}
        <button type="button" className="button-ghost" onClick={() => navigate("schedule", "edit")}>
          Set up your week
        </button>
      </>
    );
  }

  const { plan: p, generic } = plan.snapshot;
  const history = plan.history;
  if (p.status === "racePast" || p.weeks.length === 0) {
    return (
      <>
        <h1 className="screen-title">Schedule</h1>
        <div className="card empty-state">
          <h2>{race!.name} is done</h2>
          <p>How did it go? Pick your next race to get a new plan.</p>
          <button type="button" className="button-primary" onClick={() => navigate("race")}>
            Pick next race
          </button>
        </div>
      </>
    );
  }

  if (rest[0] === "plan") {
    return (
      <PlanOverview
        plan={p}
        raceName={race!.name}
        raceDay={dayNumberOf(race!.date)}
        expectedHours={hours!}
        generic={generic}
        history={history}
        runNames={plan.runNames}
        today={plan.today}
        onBack={() => navigate("schedule")}
        onOpenWeek={(start) => navigate("schedule", "week", dateOfDayNumber(start))}
        onEditSchedule={() => navigate("schedule", "edit")}
      />
    );
  }

  const all = weeks!;
  const thisMonday = mondayOf(plan.today);
  const current = Math.max(0, all.findIndex((w) => w.start === thisMonday));
  const wantStart = rest[0] === "week" && rest[1] ? mondayOf(dayNumberOf(rest[1])) : thisMonday;
  const found = all.findIndex((w) => w.start === wantStart);
  const index = found < 0 ? current : found;
  const week = all[index];
  const goWeek = (i: number) => navigate("schedule", ...(i === current ? [] : ["week", dateOfDayNumber(all[i].start)]));
  const weeksAgo = (thisMonday - week.start) / 7;
  const overline = weeksAgo === 1 ? "Last week" : weeksAgo > 1 ? `${weeksAgo} weeks ago` : undefined;
  const longSession = week.sessions.find((s) => s.kind === "long");
  const canMove = !!longSession && week.start + 7 > plan.today;
  const moveLongRun = (weekday: number) => {
    planSettingsStore.set((s) => ({ ...s, longRunMoves: { ...s.longRunMoves, [dateOfDayNumber(week.start)]: weekday } }));
    setMoving(null);
    setOpenSession(null);
  };

  // The open session as the latest plan has it (a terrain switch re-plans).
  const shown = openSession && (week.sessions.find((x) => x.day === openSession.day && x.kind === openSession.kind) ?? openSession);
  return (
    <>
      {p.status === "recovering" && (
        <div className="card empty-state">
          <h2>Recovering from {race!.name}</h2>
          <p>Days off, then easy running. Pick your next race when you're ready: its plan starts with what's left of this.</p>
          <button type="button" className="button-ghost" onClick={() => navigate("race")}>
            Pick next race
          </button>
        </div>
      )}
      <WeekView
        week={week}
        weekNumber={index - current + 1}
        weekCount={p.weeks.length}
        overline={overline}
        history={history}
        today={plan.today}
        doneOf={doneOf}
        targets={targets}
        onOpen={setOpenSession}
        onPrev={index > 0 ? () => goWeek(index - 1) : undefined}
        onNext={index < all.length - 1 ? () => goWeek(index + 1) : undefined}
        onMoveLongRun={canMove ? () => setMoving(weekdayOf(longSession!.day)) : undefined}
        onEditSchedule={() => navigate("schedule", "edit")}
        onAllWeeks={() => navigate("schedule", "plan")}
        onProgress={() => navigate("schedule", "progress")}
      />
      {shown && (
        <SessionSheet
          session={shown}
          runs={openSession.kind === "strength" ? [] : history.filter((r) => r.day === openSession.day)}
          raceName={race!.name}
          raceGPerH={formInputs.intakeGPerH}
          strengthCounts={settings.schedule.strengthCountsInBudget}
          targets={targets}
          bodyMassKg={formInputs.bodyMassKg}
          done={doneOf(openSession)}
          onToggleDone={() => toggleSessionDone(openSession, doneOf(openSession), plan.today)}
          today={plan.today}
          {...(openSession.kind === "long"
            ? { move: canMove && openSession.day >= plan.today ? longRunMove(week.start, weekdayOf(openSession.day), moveLongRun) : undefined }
            : sessionControls(shown, weeks, plan.today, () => setOpenSession(null)))}
          onClose={() => setOpenSession(null)}
        />
      )}
      {moving !== null && (
        <MoveLongRunSheet weekStart={week.start} currentWeekday={moving} today={plan.today} onMove={moveLongRun} onClose={() => setMoving(null)} />
      )}
    </>
  );
}
