// §3 Schedule, §8. The owner's own cron evaluator, lifted with its
// explaining comments. Pure TypeScript,
// no imports: 5-field parsing, IANA time zones through Intl, DST handling and
// Vixie's day rule. Changed for v1: 3-letter names are accepted (the protocol
// lists them), the `nL` last-day extension is not (it does not), and the
// search reaches far enough for a 29 February across 2100.

/** The five cron fields, expanded. `*Restricted` is what makes the day rule below Vixie's rule. */
interface CronFields {
  minutes: readonly number[];
  hours: readonly number[];
  daysOfMonth: readonly number[];
  months: readonly number[];
  /** 0 = Sunday. `7` is normalised to `0` on parse, as every cron implementation does. */
  daysOfWeek: readonly number[];
  /** The day-of-month field was not `*`. */
  domRestricted: boolean;
  /** The day-of-week field was not `*`. */
  dowRestricted: boolean;
}

/**
 * How far ahead `nextCronRun` searches before answering "never". The longest
 * wait a valid expression can have is a 29 February: 2096 to 2104 is 2,922
 * days, because 2100 is not a leap year.
 */
const MAX_SEARCH_DAYS = 3000;

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  /** 3-letter names, case-insensitive; names[i] means min + i. */
  names?: readonly string[];
}

const FIELDS: readonly FieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day-of-month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTH_NAMES },
  { label: "day-of-week", min: 0, max: 7, names: DAY_NAMES },
];

/**
 * Expand one cron field, or throw naming the field and the token.
 *
 * Accepts `*`, `n`, `n-m`, and any of those with `/step`; in the month and
 * day-of-week fields a 3-letter name may stand for a number. A bare `n/step` is
 * an OPEN range from `n` to the field maximum, which is Vixie's reading and the
 * one every deployment's crontab assumes: `5/15 * * * *` is 5, 20, 35, 50 and
 * not "5 only".
 *
 * REFUSES the extensions `L`, `W`, `#`, `?`. Another evaluator accepts several
 * of those, so an expression is rejected here LOUDLY, at the moment somebody
 * writes it, rather than being accepted and then evaluated differently
 * somewhere else. Two clocks disagreeing about when a job runs is the failure
 * this refusal buys out of.
 */
function parseCronField(raw: string, spec: FieldSpec): number[] {
  const { label, min, max, names } = spec;
  const allowed = `use numbers${names ? ", 3-letter names" : ""}, "*", ranges (a-b), lists (a,b) or steps (/n)`;
  const value = (text: string): number => {
    if (/^\d+$/.test(text)) return Number(text);
    const index = names?.indexOf(text.toUpperCase()) ?? -1;
    if (index === -1) throw new Error(`${label} field "${raw}": "${text}" is not a ${label}; ${allowed}`);
    return min + index;
  };
  const values = new Set<number>();
  for (const token of raw.split(",")) {
    const match = /^(\*|(\d{1,2}|[A-Za-z]{3})(?:-(\d{1,2}|[A-Za-z]{3}))?)(?:\/(\d{1,2}))?$/.exec(token);
    if (!match) throw new Error(`${label} field "${raw}" is not valid: ${allowed}`);
    const [, whole = "", first = "", last, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new Error(`${label} field "${raw}": a step must be at least 1`);

    let low: number;
    let high: number;
    if (whole === "*") {
      low = min;
      high = max;
    } else {
      low = value(first);
      // See the header: a bare value with a step is an open range, without one it is a single value.
      high = last !== undefined ? value(last) : stepText === undefined ? low : max;
    }
    if (low < min || high > max || low > high) {
      throw new Error(`${label} field "${raw}": "${token}" is outside ${min}-${max} or runs backwards`);
    }
    for (let v = low; v <= high; v += step) values.add(v);
  }
  return [...values].toSorted((a, b) => a - b);
}

/**
 * Parse a five-field cron string, or throw.
 *
 * Five fields exactly: seconds are not accepted. A six-field cron would make
 * the shortest cadence one second.
 */
function parseCron(cron: string): CronFields {
  if (cron !== cron.trim()) throw new Error("must not start or end with a space");
  const tokens = cron.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length !== 5) {
    throw new Error(`must be 5 fields (minute hour day-of-month month day-of-week), got ${tokens.length}`);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = tokens.map((token, i) => parseCronField(token, FIELDS[i] as FieldSpec)) as [
    number[],
    number[],
    number[],
    number[],
    number[],
  ];
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek: [...new Set(daysOfWeek.map((d) => (d === 7 ? 0 : d)))].toSorted((a, b) => a - b),
    domRestricted: tokens[2] !== "*",
    dowRestricted: tokens[4] !== "*",
  };
}

/**
 * Whether the runtime's ICU knows this zone.
 *
 * `Intl.DateTimeFormat` throws `RangeError` on an unknown `timeZone`, which is
 * the only IANA database Node exposes.
 */
function isValidTimeZone(timezone: string): boolean {
  if (timezone.length === 0) return false;
  try {
    // Constructing the formatter IS the probe: Node exposes no non-throwing lookup. `resolvedOptions()`
    // is read so the construction is not a bare side effect.
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

/** A wall-clock reading in some zone. Minute resolution: cron has no finer field. */
interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

type CalendarDay = Omit<WallClock, "hour" | "minute">;

/** Formatters are expensive to build and immutable once built, so they are cached per zone. */
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = zoneFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      // `hourCycle: "h23"` and NOT `hour12: false`: several ICU versions render midnight as "24"
      // under the latter, which would put every daily schedule an hour into the previous day. The
      // `=== 24` normalisation below is the belt to that braces, because the bug has come back.
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    zoneFormatters.set(timezone, formatter);
  }
  return formatter;
}

/** What the clock on the wall in `timezone` reads at instant `at`. */
function wallClockIn(timezone: string, at: Date): WallClock {
  const parts = zoneFormatter(timezone).formatToParts(at);
  const read = (type: string): number => {
    const found = parts.find((p) => p.type === type);
    return found ? Number(found.value) : Number.NaN;
  };
  const hour = read("hour");
  return { year: read("year"), month: read("month"), day: read("day"), hour: hour === 24 ? 0 : hour, minute: read("minute") };
}

/** The zone's UTC offset in milliseconds at instant `ts`: `local = utc + offset`. */
function zoneOffsetAt(timezone: string, ts: number): number {
  const wall = wallClockIn(timezone, new Date(ts));
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // Every IANA offset is a whole number of minutes, so comparing at minute resolution is exact.
  return asUtc - Math.floor(ts / 60_000) * 60_000;
}

/**
 * The instant at which the clock in `timezone` reads `wall`, or null when it never does.
 *
 * NULL IS THE DST SPRING-FORWARD GAP and it is a real answer, not an error: on
 * the morning the clocks go forward, 02:30 does not happen, so a schedule set
 * for 02:30 does not fire that day and fires normally the next. The
 * alternative — firing at 03:00 instead — moves an unattended job to a time
 * nobody asked for, once a year, in one direction only.
 *
 * The FALL-BACK ambiguity (a wall clock that happens twice) resolves to the
 * occurrence whose offset is in force at the naive guess — measured, not
 * assumed: 01:30 on 2026-11-01 in America/New_York comes back as 05:30Z (EDT,
 * the first), and 02:30 on 2026-10-25 in Europe/Berlin as 01:30Z (CET, the
 * second). Which one it picks matters less than that it picks ONE, the same
 * one for every wall time of that day: a schedule must not fire twice.
 */
function wallClockToInstant(timezone: string, wall: WallClock): Date | null {
  const target = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // Guess with the offset at the naive instant, then re-measure at the guess. Two passes converge
  // for every offset the IANA database contains; the round-trip below is what verifies it did.
  let ts = target - zoneOffsetAt(timezone, target);
  ts = target - zoneOffsetAt(timezone, ts);
  const check = wallClockIn(timezone, new Date(ts));
  if (
    check.year !== wall.year ||
    check.month !== wall.month ||
    check.day !== wall.day ||
    check.hour !== wall.hour ||
    check.minute !== wall.minute
  ) {
    return null;
  }
  return new Date(ts);
}

/** Civil-calendar day arithmetic. No zone is involved: this walks the calendar, not the clock. */
function addCalendarDays(from: CalendarDay, days: number): CalendarDay {
  const shifted = new Date(Date.UTC(from.year, from.month - 1, from.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function weekdayOf(day: CalendarDay): number {
  return new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
}

/**
 * Vixie's day rule, which is the one surprising thing about cron and the one everybody gets wrong.
 *
 * When BOTH day-of-month and day-of-week are restricted the day matches if
 * EITHER matches — `0 9 1 * 1` is "the 1st, AND every Monday", not "a Monday
 * that is also the 1st". When only one is restricted, that one decides. When
 * neither is, every day matches.
 */
function dayMatches(fields: CronFields, day: CalendarDay): boolean {
  if (!fields.months.includes(day.month)) return false;
  const domHit = fields.daysOfMonth.includes(day.day);
  const dowHit = fields.daysOfWeek.includes(weekdayOf(day));
  if (fields.domRestricted && fields.dowRestricted) return domHit || dowHit;
  if (fields.domRestricted) return domHit;
  if (fields.dowRestricted) return dowHit;
  return true;
}

/**
 * The first instant at or after `from` (a whole minute) at which `fields` fire
 * in `timezone`, or null when they never do inside `MAX_SEARCH_DAYS`.
 */
function nextFire(fields: CronFields, timezone: string, from: number): Date | null {
  const start = wallClockIn(timezone, new Date(from));
  const startMinute = start.hour * 60 + start.minute;
  for (let offset = 0; offset <= MAX_SEARCH_DAYS; offset++) {
    const day = addCalendarDays(start, offset);
    if (!dayMatches(fields, day)) continue;
    for (const hour of fields.hours) {
      for (const minute of fields.minutes) {
        // On the first day, a wall time well before `start` is past. Not every earlier one: in the
        // hour a fall-back repeats, `start` may read 02:45 in the first pass while 02:30 of the second
        // pass is still ahead. 180 minutes covers every repeat the IANA database has (Troll's is 2 h).
        if (offset === 0 && hour * 60 + minute < startMinute - 180) continue;
        const at = wallClockToInstant(timezone, { ...day, hour, minute });
        // `at >= from` is not redundant with the skip above: across a fall-back the same wall
        // clock maps to two instants and the earlier one can precede `from`.
        if (at && at.getTime() >= from) return at;
      }
    }
  }
  return null;
}

// ---------- the whole calendar, once ----------

/**
 * 28 years of days. Every combination of month, day of month, weekday and
 * "is the next day 29 February" occurs in it: the window crosses no century
 * year, so it holds 7 leap years whose 29 February falls on each weekday once.
 * What an expression does on such a day it does on every day like it, so a
 * fact checked here holds for all time.
 */
const WINDOW_START = { year: 2026, month: 1, day: 1 };
const WINDOW_DAYS = Math.round((Date.UTC(2054, 0, 1) - Date.UTC(2026, 0, 1)) / 86_400_000);

/** The minutes of the day (0..1439) at which `fields` fire on a day they match. */
function timesOfDay(fields: CronFields): number[] {
  return fields.hours.flatMap((h) => fields.minutes.map((m) => h * 60 + m));
}

const pad = (n: number) => String(n).padStart(2, "0");

function wallText(day: CalendarDay, minuteOfDay: number): string {
  return `${day.year}-${pad(day.month)}-${pad(day.day)} ${pad(Math.floor(minuteOfDay / 60))}:${pad(minuteOfDay % 60)}`;
}

function parseAll(expr: string | readonly string[]): CronFields[] {
  return (typeof expr === "string" ? [expr] : expr).map(parseCron);
}

// ---------- public ----------

/** Why `expr` is not a usable 5-field cron expression, or undefined when it is. */
export function cronError(expr: string): string | undefined {
  let fields: CronFields;
  try {
    fields = parseCron(expr);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  // A legal expression can fire never: `0 0 30 2 *` is the 30th of February.
  for (let i = 0; i < WINDOW_DAYS; i++) if (dayMatches(fields, addCalendarDays(WINDOW_START, i))) return undefined;
  return "never runs";
}

export function isValidCron(expr: string): boolean {
  return cronError(expr) === undefined;
}

/**
 * The first run strictly after `after` (from the next whole minute) of `expr`,
 * or of the earliest of several, in `timeZone` (IANA). Throws on an
 * expression cronError refuses and on an unknown zone.
 */
export function nextCronRun(expr: string | readonly string[], after: Date, timeZone: string): Date {
  const all = parseAll(expr);
  if (all.length === 0) throw new Error("no cron expression given");
  if (!isValidTimeZone(timeZone)) throw new RangeError(`"${timeZone}" is not an IANA time zone this runtime knows`);
  if (!Number.isFinite(after.getTime())) throw new RangeError("after is an invalid Date");
  // The NEXT whole minute: a schedule must never re-fire for the minute it just fired in.
  const from = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  let best: Date | null = null;
  for (const fields of all) {
    const at = nextFire(fields, timeZone, from);
    if (at && (!best || at < best)) best = at;
  }
  if (!best) throw new Error(`no run within ${MAX_SEARCH_DAYS} days after ${after.toISOString()}`);
  return best;
}

export interface CronGap {
  minutes: number;
  /** The two runs that close together, as wall-clock times "YYYY-MM-DD HH:MM". */
  first: string;
  second: string;
}

/**
 * The shortest time between two runs of `expr`, or of several together (an
 * option's list), with the first two runs that are that close; undefined when
 * there are not two runs. Exact, not an estimate: it walks every kind of day
 * the calendar has (see WINDOW_DAYS), including the step from one day to the
 * next. Measured on the wall clock, the way the owner reads the schedule.
 * Throws on an expression cronError refuses.
 */
export function minCronGap(expr: string | readonly string[]): CronGap | undefined {
  const all = parseAll(expr);
  const times = all.map(timesOfDay);
  // The runs of a day depend only on which expressions match it ("101": the first and third):
  // computed once per combination.
  const byMask = new Map<string, { times: number[]; gap: number; at: number }>();
  const runsOf = (mask: string) => {
    let found = byMask.get(mask);
    if (!found) {
      const merged = [...new Set(times.filter((_, i) => mask[i] === "1").flat())].toSorted((a, b) => a - b);
      found = { times: merged, gap: Number.POSITIVE_INFINITY, at: -1 };
      for (let i = 1; i < merged.length; i++) {
        const gap = (merged[i] as number) - (merged[i - 1] as number);
        if (gap < found.gap) found = { ...found, gap, at: i - 1 };
      }
      byMask.set(mask, found);
    }
    return found;
  };

  let best: CronGap | undefined;
  let previous: { index: number; day: CalendarDay; last: number } | undefined;
  for (let i = 0; i < WINDOW_DAYS; i++) {
    const day = addCalendarDays(WINDOW_START, i);
    const mask = all.map((fields) => (dayMatches(fields, day) ? "1" : "0")).join("");
    if (!mask.includes("1")) continue;
    const runs = runsOf(mask);
    const firstRun = runs.times[0] as number;
    if (previous) {
      const gap = (i - previous.index) * 1440 - previous.last + firstRun;
      if (!best || gap < best.minutes) best = { minutes: gap, first: wallText(previous.day, previous.last), second: wallText(day, firstRun) };
    }
    if (runs.at >= 0 && (!best || runs.gap < best.minutes)) {
      best = { minutes: runs.gap, first: wallText(day, runs.times[runs.at] as number), second: wallText(day, runs.times[runs.at + 1] as number) };
    }
    previous = { index: i, day, last: runs.times.at(-1) as number };
  }
  return best;
}
