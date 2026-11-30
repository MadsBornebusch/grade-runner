import { MoveSessionSheet } from "./MoveSessionSheet";
import { longRunMove } from "./sessionMoves";

interface MoveLongRunSheetProps {
  weekStart: number;
  currentWeekday: number;
  today: number;
  onMove: (weekday: number) => void;
  onClose: () => void;
}

export function MoveLongRunSheet({ weekStart, currentWeekday, today, onMove, onClose }: MoveLongRunSheetProps) {
  return <MoveSessionSheet move={longRunMove(weekStart, currentWeekday, onMove)} today={today} onClose={onClose} />;
}
