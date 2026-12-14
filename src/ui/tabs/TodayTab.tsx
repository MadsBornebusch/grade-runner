import { useMemo, useState } from "react";
import { sessionState, toggleSessionDone, useSessionDone, type SessionDone } from "../plan/useSessionDone";
import { intensityTargets } from "../plan/intensity";
import { ArrowsClockwise, CaretRight, CheckCircle, FlagCheckered, Moon, XCircle } from "@phosphor-icons/react";
import { useSyncExternalStore } from "react";
import { runsNeedingFuelLog } from "../../plan/carbLadder";
import { dateOfDayNumber, dayNumberOf, type DatedHistoryRun } from "../../plan/historyFromRuns";
import { matchDay } from "../../plan/matchSessions";
import { mondayOf, type Phase, type PlannedSession, type PlanWeek } from "../../plan/planGenerator";
import { fuelLogStore } from "../../storage/fuelLogs";
import { planSettingsStore } from "../../storage/planSettings";
import { predictionLogStore, raceLogKey } from "../../storage/predictionLog";
import { loadSeries, longTermChange } from "../../plan/progressSeries";
import { getBackfillStatus, subscribeToBackfill } from "../backfillRuns";
import type { FormInputs } from "../formInputs";
import { CheckinCard } from "../plan/CheckinCard";
import { FuelLogCard } from "../plan/FuelLogCard";
import { PlanEmptyState } from "../plan/PlanEmptyState";
import { loadTrend, predictionDelta } from "../plan/progressCopy";
import { RestRow, SessionCard } from "../plan/SessionCard";
import { KIND_ICON } from "../plan/kindIcons";
import { SessionSheet } from "../plan/SessionSheet";
import { sessionControls } from "../plan/sessionMoves";
import { weekProgress } from "../plan/planViewModel";
import { PHASE_LABEL, sessionTitle, WEEKDAY_LETTER, dayLabel, dayName, formatMinutes, formatMinutesExact } from "../plan/planCopy";
import type { TabId } from "../useHashRoute";
import type { PlanState } from "../usePlan";

interface TodayTabProps {
  plan: PlanState;
  formInputs: FormInputs;
  navigate: (tab: TabId, ...rest: string[]) => void;
}

export function TodayTab({ plan, formInputs, navigate }: TodayTabProps) {
  const settings = planSettingsStore.use();
  // Done strength and hikes on the day they were done.
  const { weeks: shownWeeks, doneOf } = useSessionDone(plan.snapshot?.plan.weeks);
  const logs = fuelLogStore.use().byRunId;
  const backfill = useSyncExternalStore(subscribeToBackfill, getBackfillStatus);
  const [openSession, setOpenSession] = useState<PlannedSession | null>(null);
  const race = settings.goalRace;
  const targets = useMemo(() => intensityTargets(formInputs, race?.raceEffortWPerKg, plan.longRunHr), [formInputs, race?.raceEffortWPerKg, plan.longRunHr]);
  const today = plan.today;
  const now = new Date();
  const header = (
    <header className="today-head">
      <div>
        <span className="overline">{now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}</span>
        <h1 className="screen-title">Today</h1>
      </div>
      {backfill.running && (
        <span className="sync-line">
          <ArrowsClockwise size={14} className="spin" /> Syncing
        </span>
      )}
    </header>
  );
  const raceLine = race && dayNumberOf(race.date) >= today && (
    <button type="button" className="race-line" onClick={() => navigate("race")}>
      <FlagCheckered size={18} weight="duotone" />
      <span>
        {race.name} · <strong className="num">{countdown(dayNumberOf(race.date) - today)}</strong>
      </span>
      <CaretRight size={16} />
    </button>
  );

  const empty = <PlanEmptyState plan={plan} raceName={race?.name} navigate={navigate} />;
  if (plan.blocker || !plan.history || !plan.snapshot) {
    return (
      <>
        {header}
        {raceLine}
        <CheckinCard today={today} hour={now.getHours()} />
        {empty}
      </>
    );
  }

  const history = plan.history;
  const weeks = shownWeeks ?? plan.snapshot.plan.weeks;
  const all = weeks.flatMap((w) => w.sessions);
  // The open session as the latest plan has it (a terrain switch re-plans).
  const shown = openSession && (all.find((x) => x.day === openSession.day && x.kind === openSession.kind) ?? openSession);
  const week = weeks.find((w) => w.start === mondayOf(today));
  const todays = all.filter((s) => s.day === today).sort((a, b) => Number(a.kind === "strength") - Number(b.kind === "strength"));
  const match = matchDay(today, all, history, today);
  const runToday = todays.find((s) => s.kind !== "strength");
  const next = all.filter((s) => s.day > today && s.kind !== "strength").slice(0, 2);
  const yesterday = matchDay(today - 1, all, history, today);
  // Missed: any of the day's sessions not done (strength unticked, a run
  // or hike with nothing logged).
  const yesterdayMissed = yesterday.runs.length === 0 && yesterday.sessions.some((s) => {
    const st = sessionState(s, yesterday.state, doneOf);
    return st === null || st === "skipped";
  });
  const loggable = history.map((r) => r);
  const fuelRuns = [
    ...runsNeedingFuelLog(loggable, logs, today),
    ...loggable.filter((r) => logs[r.runId]?.loggedOn === dateOfDayNumber(today) && !logs[r.runId].skipped),
  ].slice(0, 2);
  const targetOn = (day: number) => all.find((s) => s.day === day && s.carbsGPerH)?.carbsGPerH;

  return (
    <>
      {header}
      {raceLine}

      {todays.length === 0 && week?.restUntil && today < week.restUntil && today >= (week.restFrom ?? -Infinity) ? (
        <div className="card hero-rest">
          <Moon size={28} weight="duotone" aria-hidden="true" />
          <div>
            <h2>Day off</h2>
            <p>Your legs are recovering from the race, even if they feel fine. No running or strength until {dayName(week.restUntil)}; walking is good.</p>
          </div>
        </div>
      ) : todays.length === 0 ? (
        <div className="card hero-rest">
          <Moon size={28} weight="duotone" aria-hidden="true" />
          <div>
            <h2>Rest day</h2>
            <p>{next[0] ? `Nothing planned. Next: ${dayName(next[0].day)}, ${sessionTitle(next[0]).toLowerCase()} ${formatMinutes(next[0].minutes)}.` : "Nothing planned."}</p>
          </div>
        </div>
      ) : (
        todays.map((s) =>
          s.kind === "race" ? (
            <button key="race" type="button" className="race-hero race-hero--today" onClick={() => navigate("race")}>
              <span className="overline race-hero__date">Race day</span>
              <h2>{s.raceName ?? race?.name}</h2>
              <span>{s.bRace ? "Good luck! Practise your race fuelling." : "Good luck! See your race plan."}</span>
            </button>
          ) : (
            <SessionCard
              key={s.kind}
              session={s}
              hero={s === runToday}
              targets={targets}
              state={((st) => (st === "today" ? null : st))(sessionState(s, match.state, doneOf))}
              ranMin={s.kind === "strength" ? undefined : match.runs.reduce((a, r) => a + r.movingMin, 0) || undefined}
              onOpen={() => setOpenSession(s)}
            />
          ),
        )
      )}

      <CheckinCard today={today} hour={now.getHours()} />
      {fuelRuns.map((r) => (
        <FuelLogCard key={r.runId} run={r} targetGPerH={targetOn(r.day)} today={today} />
      ))}

      {(yesterday.sessions.length > 0 || yesterday.runs.length > 0) && (
        <section>
          <h3 className="section-title">Yesterday</h3>
          <div className="card list-row">
            {yesterdayMissed ? <XCircle size={18} className="muted" /> : <CheckCircle size={18} weight="fill" className="success" />}
            <span className="num">
              {yesterday.sessions.map(sessionTitle).join(" + ") || "Extra run"}
              {yesterday.runs.length > 0
                ? ` · ran ${formatMinutesExact(yesterday.runs.reduce((a, r) => a + r.movingMin, 0))}, ${yesterday.runs.reduce((a, r) => a + r.distanceKm, 0).toFixed(1)} km`
                : yesterdayMissed
                  ? " · missed"
                  : ""}
            </span>
          </div>
        </section>
      )}
      {yesterday.sessions.length === 0 && yesterday.runs.length === 0 && today - 1 >= mondayOf(today) && (
        <section>
          <h3 className="section-title">Yesterday</h3>
          <RestRow text="Rest day" />
        </section>
      )}

      {week && <WeekStrip plan={plan} week={week} doneOf={doneOf} onOpen={() => navigate("schedule")} />}

      <ProgressLine history={history} today={today} phase={week?.phase} onOpen={() => navigate("today", "progress")} />

      {next.length > 0 && (
        <section>
          <h3 className="section-title">Coming up</h3>
          <div className="card list">
            {next.map((s) => {
              const I = KIND_ICON[s.kind];
              return (
                <button key={s.day} type="button" className={`list-row kind-${s.kind}`} onClick={() => setOpenSession(s)}>
                  <I size={20} weight="duotone" className="kind-ink" />
                  <span>
                    {dayLabel(s.day)} · {sessionTitle(s)} <span className="num muted">{s.kind === "race" ? "" : formatMinutes(s.minutes)}</span>
                  </span>
                  <CaretRight size={16} />
                </button>
              );
            })}
          </div>
        </section>
      )}

      {shown && (
        <SessionSheet
          session={shown}
          runs={openSession.kind === "strength" ? [] : history.filter((r) => r.day === openSession.day)}
          raceName={race?.name ?? "Race"}
          raceGPerH={formInputs.intakeGPerH}
          strengthCounts={settings.schedule.strengthCountsInBudget}
          targets={targets}
          bodyMassKg={formInputs.bodyMassKg}
          done={doneOf(openSession)}
          onToggleDone={() => toggleSessionDone(openSession, doneOf(openSession), today)}
          today={today}
          {...sessionControls(shown, weeks, today, !!doneOf(shown), () => setOpenSession(null))}
          onClose={() => setOpenSession(null)}
        />
      )}
    </>
  );
}

function countdown(days: number): string {
  if (days === 0) return "today";
  if (days < 14) return `${days} day${days === 1 ? "" : "s"} to go`;
  return `${Math.round(days / 7)} weeks to go`;
}

function WeekStrip({ plan, week, doneOf, onOpen }: { plan: PlanState; week: PlanWeek; doneOf: SessionDone; onOpen: () => void }) {
  const weekStart = week.start;
  const history = plan.history!;
  const { doneMin, plannedMin } = weekProgress(week, history, plan.today, (s) => !!doneOf(s));
  return (
    <section>
      <button type="button" className="section-title section-title--link" onClick={onOpen}>
        This week · {PHASE_LABEL[week.phase]} <CaretRight size={14} />
      </button>
      <div className="card week-strip-card">
        <div className="week-strip">
          {Array.from({ length: 7 }, (_, i) => {
            const day = weekStart + i;
            const m = matchDay(day, week.sessions, history, plan.today);
            const kinds = m.sessions.map((s) => s.kind).slice(0, 2);
            return (
              <div key={i} className={`week-strip__day${day === plan.today ? " week-strip__day--today" : ""}${day < plan.today ? " week-strip__day--past" : ""}`}>
                <span className="week-strip__wd">{WEEKDAY_LETTER[i]}</span>
                <span className="week-strip__date num">{dateOfDayNumber(day).slice(8).replace(/^0/, "")}</span>
                <span className="week-strip__icons">
                  {m.runs.length > 0 || (m.sessions.length > 0 && m.sessions.every((s) => sessionState(s, m.state, doneOf) === "done")) ? (
                    <CheckCircle size={14} weight="fill" className="success" />
                  ) : kinds.length ? (
                    kinds.map((k) => {
                      const I = KIND_ICON[k];
                      return <I key={k} size={14} weight="fill" className={`kind-solid kind-${k}`} />;
                    })
                  ) : (
                    <span className="week-strip__rest" />
                  )}
                </span>
              </div>
            );
          })}
        </div>
        <div className="meter">
          <div className="meter__fill" style={{ width: `${plannedMin ? Math.min(100, (100 * doneMin) / plannedMin) : 0}%` }} />
        </div>
        <p className="help num">
          {formatMinutesExact(doneMin)} of {formatMinutes(plannedMin)} running done
        </p>
      </div>
    </section>
  );
}

/** One line on Today: a sparkline of the 6-week load over 3 months, its
 * trend read against this week's phase, and the prediction's change. */
function ProgressLine({ history, today, phase, onOpen }: { history: DatedHistoryRun[]; today: number; phase?: Phase; onOpen: () => void }) {
  const race = planSettingsStore.use().goalRace;
  const log = predictionLogStore.use().byRace;
  const series = useMemo(() => loadSeries(history, today, today - 91), [history, today]);
  const trend = loadTrend(longTermChange(series, 28), phase);
  const delta = race ? predictionDelta(log[raceLogKey(race)] ?? []) : null;
  const level = series.at(-1)?.longTerm;
  const parts = [trend?.text ?? (level ? `6-week load ${Math.round(level)}` : null), delta && `finish ${delta.text.replace(/ since .*/, "")}`].filter(Boolean);
  return (
    <button type="button" className="card list-row progress-line" onClick={onOpen}>
      <span className="progress-line__text">
        <strong>Progress</strong>
        {parts.length > 0 && <span className="muted"> · {parts.join(", ")}</span>}
      </span>
      <Sparkline values={series.map((p) => p.longTerm)} />
      <CaretRight size={16} />
    </button>
  );
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const w = 72;
  const h = 28;
  const max = Math.max(...values) || 1;
  const min = Math.min(...values);
  const y = (v: number) => h - 2 - ((v - min) / (max - min || 1)) * (h - 4);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${y(v).toFixed(1)}`);
  return (
    <svg className="sparkline" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polygon points={`0,${h} ${pts.join(" ")} ${w},${h}`} className="sparkline__fill" />
      <polyline points={pts.join(" ")} className="sparkline__line" />
    </svg>
  );
}
