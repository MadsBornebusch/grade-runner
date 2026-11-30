import { useState } from "react";
import { Sheet } from "./Sheet";
import { WEEKDAY_LONG, dayName, shortDate } from "./planCopy";

export interface SessionMove {
  title: string;
  help: string;
  weekStart: number;
  currentWeekday: number;
  /** Days that can't be picked (absolute): past days, the long-run day. */
  blocked: number[];
  /** Offer "Automatic" (back to the plan's own day). */
  canAuto: boolean;
  onMove: (weekday: number | null) => void;
}

export function MoveSessionSheet({ move, today, onClose }: { move: SessionMove; today: number; onClose: () => void }) {
  const [picked, setPicked] = useState<number>(move.currentWeekday);
  const { weekStart } = move;
  return (
    <Sheet title={move.title} onClose={onClose}>
      <div className="day-picker day-picker--wide" role="radiogroup" aria-label="Day">
        {Array.from({ length: 7 }, (_, wd) => {
          const day = weekStart + wd;
          return (
            <button
              key={wd}
              type="button"
              role="radio"
              aria-checked={picked === wd}
              disabled={day < today || move.blocked.includes(day)}
              className={picked === wd ? "day-picker__day day-picker__day--on" : "day-picker__day"}
              onClick={() => setPicked(wd)}
            >
              <span>{dayName(day)}</span>
              <span className="day-picker__date num">{shortDate(day).split(" ")[0]}</span>
            </button>
          );
        })}
      </div>
      <p className="help">{move.help}</p>
      <div className="sheet__actions">
        <button type="button" className="button-primary" disabled={picked === move.currentWeekday} onClick={() => move.onMove(picked)}>
          Move to {WEEKDAY_LONG[picked]}
        </button>
        {move.canAuto && (
          <button type="button" className="button-ghost" onClick={() => move.onMove(null)}>
            Let the plan pick
          </button>
        )}
        <button type="button" className="button-ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Sheet>
  );
}
