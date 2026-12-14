import { useState } from "react";
import { Flag, Plus, Trash, Warning } from "@phosphor-icons/react";
import { dayNumberOf } from "../../plan/historyFromRuns";
import { localDateKey } from "../../plan/loadLedger";
import { planSettingsStore, type BRaceSettings } from "../../storage/planSettings";
import { formatDuration, parseDurationToSeconds } from "../format";
import { TIME_ZONE, type PlanState } from "../usePlan";
import { raceConflictText, shortDate } from "./planCopy";

/** Days a past B race stays listed. */
const KEEP_PAST_DAYS = 28;

/** B races (user request, 2026-12-14): races that matter but aren't the
 * goal. The plan tapers for each and recovers from it by its length. */
export function BRacesCard({ plan }: { plan: PlanState }) {
  const settings = planSettingsStore.use();
  const [editing, setEditing] = useState<BRaceSettings | "new" | null>(null);
  const goalName = settings.goalRace?.name ?? "your goal race";
  const conflicts = plan.snapshot?.plan.raceConflicts ?? [];
  const todayIso = localDateKey(new Date(), TIME_ZONE);
  // Past ones stay a while: their days off and recovery still shape the
  // plan, and a race not run should be removable.
  const races = [...settings.bRaces].filter((b) => dayNumberOf(b.date) >= dayNumberOf(todayIso) - KEEP_PAST_DAYS).sort((a, b) => a.date.localeCompare(b.date));

  const remove = (b: BRaceSettings) => {
    if (!window.confirm(`Remove ${b.name}?`)) return;
    planSettingsStore.set((s) => ({ ...s, bRaces: s.bRaces.filter((x) => x.id !== b.id) }));
  };

  return (
    <section>
      <h3 className="section-title">B races</h3>
      <div className="card list course-list">
        {races.map((b) => {
          const past = b.date < todayIso;
          const issues = past ? [] : conflicts.filter((c) => c.day === dayNumberOf(b.date) && c.name === b.name);
          return editing !== null && editing !== "new" && editing.id === b.id ? (
            <BRaceForm key={b.id} initial={b} todayIso={todayIso} onDone={() => setEditing(null)} />
          ) : (
            <div key={b.id}>
              <div className="course-list__row">
                <button type="button" className="list-row" onClick={() => setEditing(b)} disabled={past}>
                  <Flag size={20} weight="duotone" className="muted" />
                  <span>
                    <span className="course-list__name">{b.name}</span>
                    <span className="num muted course-list__facts">
                      {shortDate(dayNumberOf(b.date))} · {formatDuration(b.expectedHours * 3600).slice(0, -3)}
                      {b.distanceKm ? ` · ${b.distanceKm} km` : ""}
                      {past && " · past: remove it if you didn’t race"}
                    </span>
                  </span>
                </button>
                <button type="button" className="icon-button course-list__delete" onClick={() => remove(b)} aria-label={`Remove ${b.name}`}>
                  <Trash size={18} />
                </button>
              </div>
              {issues.map((c) => (
                <p key={c.issue} className="b-race__warning">
                  <Warning size={16} weight="duotone" aria-hidden="true" /> {raceConflictText(c, goalName)}
                </p>
              ))}
            </div>
          );
        })}
        {editing === "new" ? (
          <BRaceForm initial={null} todayIso={todayIso} onDone={() => setEditing(null)} />
        ) : (
          <button type="button" className="list-row course-list__add" onClick={() => setEditing("new")}>
            <Plus size={20} />
            <span>Add a B race</span>
          </button>
        )}
      </div>
      <p className="help">A race that matters but isn't your goal. The plan eases off before it and gives you days off and easy weeks after, both by its length.</p>
    </section>
  );
}

function BRaceForm({ initial, todayIso, onDone }: { initial: BRaceSettings | null; todayIso: string; onDone: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [time, setTime] = useState(initial ? formatDuration(initial.expectedHours * 3600).slice(0, -3) : "");
  const [distance, setDistance] = useState(initial?.distanceKm ? String(initial.distanceKm) : "");
  const seconds = parseDurationToSeconds(time);
  const km = distance.trim() ? Number(distance.replace(",", ".")) : null;
  const valid = !!name.trim() && !!date && date >= todayIso && !!seconds && seconds >= 1800 && (km === null || (Number.isFinite(km) && km > 0));
  return (
    <form
      className="b-race__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        const race: BRaceSettings = { id: initial?.id ?? crypto.randomUUID(), name: name.trim(), date, expectedHours: seconds! / 3600, distanceKm: km, descentM: initial?.descentM ?? null };
        planSettingsStore.set((s) => ({ ...s, bRaces: [...s.bRaces.filter((x) => x.id !== race.id), race] }));
        onDone();
      }}
    >
      <label className="form-row">
        <span>Name</span>
        <input type="text" value={name} autoFocus placeholder="Race name" onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="form-row">
        <span>Date</span>
        <input type="date" value={date} min={todayIso} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label className="form-row">
        <span>Expected time</span>
        <input type="text" inputMode="decimal" placeholder="H:MM" value={time} onChange={(e) => setTime(e.target.value)} />
      </label>
      <label className="form-row">
        <span>Distance, km</span>
        <input type="text" inputMode="decimal" placeholder="Optional" value={distance} onChange={(e) => setDistance(e.target.value)} />
      </label>
      <p className="help">The expected time sets the taper and the recovery: a rough guess is fine.</p>
      <div className="sheet__actions">
        <button type="submit" className="button-primary" disabled={!valid}>
          {initial ? "Save" : "Add B race"}
        </button>
        <button type="button" className="button-ghost" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
