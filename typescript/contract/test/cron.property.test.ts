// Properties of the cron evaluator over generated expressions, instants and zones, checked against
// an oracle that knows the expression only as the sets it was generated from. Seeded, so a run is
// repeatable: a failure names its seed and case; PROPERTY_SEED=<n> runs another sample.
import { describe, expect, it } from "vitest";
import { isValidCron, nextCronRun } from "../src/index.js";

const SEED = Number(process.env.PROPERTY_SEED ?? 20261209);
const CASES = 300;

/** mulberry32: a small seeded generator, enough to sample cases. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Field {
  text: string;
  /** The values it stands for; null for `*`. */
  values: Set<number> | null;
}

interface Expr {
  text: string;
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number> | null;
  months: Set<number> | null;
  dow: Set<number> | null;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function gen(seed: number) {
  const r = rng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)] as T;
  const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const name = (n: number, lo: number, names?: readonly string[]) => (names && r() < 0.3 ? (names[n - lo] as string) : String(n));

  /** One field: `*`, a value, a range, a step, or a list; values from lo to hi, a step's to the field's own top. */
  function field(lo: number, hi: number, star: boolean, names?: readonly string[], top = hi): Field {
    const kind = int(star ? 0 : 1, 4);
    if (kind === 0) return { text: "*", values: null };
    if (kind === 1) {
      const v = int(lo, hi);
      return { text: name(v, lo, names), values: new Set([v]) };
    }
    if (kind === 2) {
      const a = int(lo, hi);
      const b = int(a, hi);
      return { text: `${name(a, lo, names)}-${name(b, lo, names)}`, values: new Set(range(a, b)) };
    }
    if (kind === 3) {
      const step = int(2, Math.max(2, Math.floor((hi - lo) / 2)));
      return { text: `*/${step}`, values: new Set(range(lo, top).filter((v) => (v - lo) % step === 0)) };
    }
    const vs = [...new Set(Array.from({ length: int(2, 4) }, () => int(lo, hi)))].toSorted((x, y) => x - y);
    return { text: vs.map((v) => name(v, lo, names)).join(","), values: new Set(vs) };
  }

  function expr(): Expr {
    const minutes = field(0, 59, r() < 0.2);
    const hours = field(0, 23, r() < 0.5);
    // Days 1-28 (a step from 1 also reaches 29-31): with any month, every expression fires (no 30 February).
    const dom = r() < 0.7 ? { text: "*", values: null } : field(1, 28, false, undefined, 31);
    const months = r() < 0.7 ? { text: "*", values: null } : field(1, 12, false, MONTHS);
    const dow = r() < 0.6 ? { text: "*", values: null } : field(0, 6, false, DAYS);
    return {
      text: [minutes, hours, dom, months, dow].map((f) => f.text).join(" "),
      minutes: minutes.values ?? new Set(range(0, 59)),
      hours: hours.values ?? new Set(range(0, 23)),
      dom: dom.values,
      months: months.values,
      dow: dow.values,
    };
  }

  /** Any minute (and second) from 2024 to 2031. */
  const instant = () => new Date(Date.UTC(2024, 0, 1) + Math.floor(r() * 8 * 365 * 86_400_000));
  return { r, int, pick, expr, instant };
}

// Zones without daylight saving, where every wall minute exists once, by their offset in minutes;
// the half and quarter hours make a zone's minutes differ from UTC's.
const FIXED_ZONES: Record<string, number> = { UTC: 0, "Asia/Ho_Chi_Minh": 420, "Asia/Kolkata": 330, "Asia/Kathmandu": 345 };
// Zones that change their clocks (Lord Howe by 30 minutes), for what holds whatever the clock does.
const DST_ZONES = ["America/New_York", "Europe/London", "Australia/Lord_Howe", "America/Santiago"];

const MINUTE = 60_000;

/** The wall clock of `at` in a fixed zone: plain arithmetic, nothing of the evaluator's. */
function wall(at: Date, zone: string) {
  const w = new Date(at.getTime() + (FIXED_ZONES[zone] as number) * MINUTE);
  return { month: w.getUTCMonth() + 1, day: w.getUTCDate(), hour: w.getUTCHours(), minute: w.getUTCMinutes(), dow: w.getUTCDay() };
}

/** Does `e` fire at the wall minute of `at`: cron's day rule, either day field when both are set. */
function fires(e: Expr, at: Date, zone: string): boolean {
  const w = wall(at, zone);
  if (!e.minutes.has(w.minute) || !e.hours.has(w.hour)) return false;
  if (e.months && !e.months.has(w.month)) return false;
  if (e.dom && e.dow) return e.dom.has(w.day) || e.dow.has(w.dow);
  return (!e.dom || e.dom.has(w.day)) && (!e.dow || e.dow.has(w.dow));
}

describe(`cron properties (seed ${SEED})`, () => {
  it("every generated expression is valid", () => {
    const g = gen(SEED);
    for (let i = 0; i < CASES; i++) {
      const e = g.expr();
      expect(isValidCron(e.text), `case ${i}: ${e.text}`).toBe(true);
    }
  });

  it("in a fixed zone, the next run is a whole minute after `after` at which the expression fires, and no minute before it fires", () => {
    const g = gen(SEED + 1);
    for (let i = 0; i < CASES; i++) {
      const e = g.expr();
      const zone = g.pick(Object.keys(FIXED_ZONES));
      const after = g.instant();
      const next = nextCronRun(e.text, after, zone);
      const label = `case ${i}: "${e.text}" in ${zone} after ${after.toISOString()} gave ${next.toISOString()}`;
      expect(next.getTime() % MINUTE, label).toBe(0);
      expect(next.getTime(), label).toBeGreaterThan(after.getTime());
      expect(fires(e, next, zone), label).toBe(true);
      // Nothing earlier: every minute between, up to two days of them (the oracle walks minute by minute).
      const first = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE;
      for (let t = first; t < next.getTime() && t < first + 2 * 1440 * MINUTE; t += MINUTE) {
        if (fires(e, new Date(t), zone)) expect.fail(`${label}, but it fires at ${new Date(t).toISOString()}`);
      }
    }
  });

  it("in any zone, asking again from any instant before the next run answers that same run, and the run after it is later", () => {
    const g = gen(SEED + 2);
    for (let i = 0; i < CASES; i++) {
      const e = g.expr();
      const zone = g.pick([...Object.keys(FIXED_ZONES), ...DST_ZONES]);
      const after = g.instant();
      const next = nextCronRun(e.text, after, zone);
      const label = `case ${i}: "${e.text}" in ${zone} after ${after.toISOString()} gave ${next.toISOString()}`;
      expect(next.getTime() % MINUTE, label).toBe(0);
      expect(next.getTime(), label).toBeGreaterThan(after.getTime());
      // Any instant from `after` to just before the run's minute starts.
      const between = new Date(after.getTime() + Math.floor(g.r() * (next.getTime() - MINUTE + 1 - after.getTime())));
      if (between.getTime() >= after.getTime() && between.getTime() < next.getTime() - MINUTE + 1) {
        expect(nextCronRun(e.text, between, zone).toISOString(), `${label}; asked from ${between.toISOString()}`).toBe(next.toISOString());
      }
      expect(nextCronRun(e.text, next, zone).getTime(), label).toBeGreaterThan(next.getTime());
    }
  });

  it("several expressions answer the earliest of their own next runs", () => {
    const g = gen(SEED + 3);
    for (let i = 0; i < CASES; i++) {
      const list = Array.from({ length: g.int(2, 3) }, () => g.expr().text);
      const zone = g.pick([...Object.keys(FIXED_ZONES), ...DST_ZONES]);
      const after = g.instant();
      const each = list.map((x) => nextCronRun(x, after, zone).getTime());
      expect(nextCronRun(list, after, zone).getTime(), `case ${i}: ${JSON.stringify(list)} in ${zone} after ${after.toISOString()}`).toBe(Math.min(...each));
    }
  });
});
