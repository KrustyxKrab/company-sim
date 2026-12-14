// Simulated time: minutes since the world epoch (day 0, Monday 00:00).

export const MIN_PER_DAY = 1440;

export const dayOf = (t: number): number => Math.floor(t / MIN_PER_DAY);
export const hourOf = (t: number): number => (t % MIN_PER_DAY) / 60;
export const isWeekend = (t: number): boolean => dayOf(t) % 7 >= 5;
export const atDayHour = (day: number, hour: number): number => day * MIN_PER_DAY + Math.round(hour * 60);

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export function fmtSim(t: number): string {
  const d = dayOf(t);
  const h = Math.floor(hourOf(t));
  const m = Math.floor(t % 60);
  return `D${d} ${DAYS[d % 7]} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Is the person at work at time t? */
export function atWork(hours: { start: number; end: number }, t: number): boolean {
  if (isWeekend(t)) return false;
  const h = hourOf(t);
  return h >= hours.start && h < hours.end;
}

/** Next moment (>= t) at which the person is at work. */
export function nextWorkStart(hours: { start: number; end: number }, t: number): number {
  if (atWork(hours, t)) return t;
  let day = dayOf(t);
  if (hourOf(t) >= hours.start) day++;
  while (day % 7 >= 5) day++;
  return atDayHour(day, hours.start);
}
