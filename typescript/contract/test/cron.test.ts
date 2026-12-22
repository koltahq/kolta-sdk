// The evaluator's cases, ported from its original tests ("cadence: parsing
// refuses what it cannot evaluate", "the next firing is a real instant in a
// real zone"), through the public functions; then the v1 additions.
import { describe, expect, it } from "vitest";
import { cronError, isValidCron, minCronGap, nextCronRun } from "../src/index.js";

const at = (iso: string) => new Date(iso);
const next = (expr: string | string[], after: string, zone = "UTC") => nextCronRun(expr, at(after), zone).toISOString();

/** The first `n` runs after `from`. */
function runs(expr: string | string[], from: string, n: number, zone = "UTC"): string[] {
  const out: string[] = [];
  let cursor = at(from);
  for (let i = 0; i < n; i++) {
    cursor = nextCronRun(expr, cursor, zone);
    out.push(cursor.toISOString());
  }
  return out;
}

describe("parsing refuses what it cannot evaluate", () => {
  it.each([
    ["0 9 * *", /5 fields/],
    ["0 0 9 * * *", /5 fields/],
    ["", /5 fields/],
    ["@daily", /5 fields/],
    [" 0 9 * * *", /start or end with a space/],
    ["0 9 * * * ", /start or end with a space/],
    ["0 9 L * *", /day-of-month/],
    ["0 9 15L * *", /day-of-month/],
    ["0 9 31L * *", /day-of-month/],
    ["0 9 * L *", /month/],
    ["0 9 * * 5L", /day-of-week/],
    ["0 9 LW * *", /day-of-month/],
    ["0 9 W31 * *", /day-of-month/],
    ["0 9 15W * *", /day-of-month/],
    ["0 9 * * 5#2", /day-of-week/],
    ["0 9 ? * *", /day-of-month/],
    ["60 9 * * *", /minute .* outside 0-59/],
    ["0 24 * * *", /hour .* outside 0-23/],
    ["0 9 0 * *", /day-of-month .* outside 1-31/],
    ["0 9 * 13 *", /month .* outside 1-12/],
    ["0 9 * * 8", /day-of-week .* outside 0-7/],
    ["0 9-5 * * *", /runs backwards/],
    ["0 9 * * FRI-MON", /runs backwards/],
    ["0 9 * * */0", /step must be at least 1/],
    ["0 9 * * MONDAY", /day-of-week/],
    ["0 9 * * XYZ", /"XYZ" is not a day-of-week/],
    ["0 9 * MON *", /"MON" is not a month/],
    ["MON 9 * * *", /minute/],
    ["x * * * *", /minute/],
    ["0 9 1,,2 * *", /day-of-month/],
    ["0 9 30 2 *", /never runs/],
    ["0 9 31 4,6,9,11 *", /never runs/],
  ])("refuses %j", (expr, message) => {
    expect(cronError(expr)).toMatch(message);
    expect(isValidCron(expr)).toBe(false);
    expect(() => nextCronRun(expr, at("2026-03-01T00:00:00Z"), "UTC")).toThrow();
  });

  it("accepts standard expressions, names in any case", () => {
    for (const expr of ["0 9 * * *", "*/15 8-17 * * 1-5", "0 9 1 * *", "30 7 * * MON-FRI", "0 9 29 2 *", "0 8,12 * JAN-MAR 1-5/2", "0 9 * dec sun", "0 9 31 * *"]) {
      expect(cronError(expr)).toBeUndefined();
    }
  });

  it("expands lists, ranges and steps the way cron does", () => {
    expect(runs("5,7 * * * *", "2026-03-01T10:00:00Z", 3)).toEqual(["2026-03-01T10:05:00.000Z", "2026-03-01T10:07:00.000Z", "2026-03-01T11:05:00.000Z"]);
    expect(runs("0-2 10 * * *", "2026-03-01T09:00:00Z", 3)).toEqual(["2026-03-01T10:00:00.000Z", "2026-03-01T10:01:00.000Z", "2026-03-01T10:02:00.000Z"]);
    expect(runs("*/20 10 * * *", "2026-03-01T09:00:00Z", 3)).toEqual(["2026-03-01T10:00:00.000Z", "2026-03-01T10:20:00.000Z", "2026-03-01T10:40:00.000Z"]);
    // A bare value with a step is an OPEN range to the field maximum — Vixie's reading, and the
    // one every crontab in the world assumes.
    expect(runs("5/15 10 * * *", "2026-03-01T09:00:00Z", 5)).toEqual([
      "2026-03-01T10:05:00.000Z",
      "2026-03-01T10:20:00.000Z",
      "2026-03-01T10:35:00.000Z",
      "2026-03-01T10:50:00.000Z",
      "2026-03-02T10:05:00.000Z",
    ]);
  });

  it("reads 3-letter names as their numbers", () => {
    expect(next("0 9 * * MON-FRI", "2026-03-06T10:00:00Z")).toBe(next("0 9 * * 1-5", "2026-03-06T10:00:00Z"));
    expect(next("0 9 1 jan,jul *", "2026-02-01T00:00:00Z")).toBe("2026-07-01T09:00:00.000Z");
    expect(next("0 9 * * SUN", "2026-03-04T00:00:00Z")).toBe("2026-03-08T09:00:00.000Z");
  });

  it("normalises day-of-week 7 to 0, so Sunday has one spelling", () => {
    expect(next("0 9 * * 7", "2026-03-04T00:00:00Z")).toBe("2026-03-08T09:00:00.000Z");
    expect(runs("0 9 * * 0,7", "2026-03-04T00:00:00Z", 2)).toEqual(["2026-03-08T09:00:00.000Z", "2026-03-15T09:00:00.000Z"]);
  });
});

describe("the next run is a real instant in a real zone", () => {
  it("finds the next hour, minute-aligned, strictly after", () => {
    expect(next("0 * * * *", "2026-03-01T10:15:00Z")).toBe("2026-03-01T11:00:00.000Z");
    expect(next("*/15 * * * *", "2026-03-01T10:07:00Z")).toBe("2026-03-01T10:15:00.000Z");
    // Never the minute it was asked in: a schedule must not re-fire for the minute it just fired in.
    expect(next("*/15 * * * *", "2026-03-01T10:15:00Z")).toBe("2026-03-01T10:30:00.000Z");
    expect(next("*/15 * * * *", "2026-03-01T10:14:59.999Z")).toBe("2026-03-01T10:15:00.000Z");
  });

  it("HONOURS THE IANA ZONE — the answer is wrong by seven hours without it", () => {
    // 06:30 in Asia/Ho_Chi_Minh (UTC+7) on 1 March is 2026-02-28T23:30Z, which has already passed,
    // so the next run is the 2nd. An implementation that ignored the zone would answer
    // 2026-03-01T06:30Z, which is a different day in a different direction.
    expect(next("30 6 * * *", "2026-03-01T00:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-03-01T23:30:00.000Z");
  });

  it("walks to Monday for a weekdays expression starting on a Friday", () => {
    expect(next("0 9 * * 1-5", "2026-03-06T10:00:00Z")).toBe("2026-03-09T09:00:00.000Z");
  });

  it("finds the next weekly and the next monthly day", () => {
    expect(next("0 9 * * 0", "2026-03-04T00:00:00Z")).toBe("2026-03-08T09:00:00.000Z");
    expect(next("0 9 28 * *", "2026-03-01T00:00:00Z")).toBe("2026-03-28T09:00:00.000Z");
  });

  it("applies Vixie's OR rule when both day fields are restricted", () => {
    // `0 9 1 * 1` is "the 1st, AND every Monday". 1 April 2026 is a Wednesday, and it still runs:
    // an AND reading would skip to the following Monday, 6 April.
    expect(next("0 9 1 * 1", "2026-03-30T10:00:00Z")).toBe("2026-04-01T09:00:00.000Z");
    expect(runs("0 9 1 * 1", "2026-03-30T10:00:00Z", 2)).toEqual(["2026-04-01T09:00:00.000Z", "2026-04-06T09:00:00.000Z"]);
  });

  it("does not guess: 0-6 and * run at the same times", () => {
    expect(next("0 9 * * 0-6", "2026-03-01T00:00:00Z")).toBe(next("0 9 * * *", "2026-03-01T00:00:00Z"));
  });

  it("SKIPS a wall clock the spring-forward gap deletes, rather than inventing one (New York)", () => {
    // US DST starts 2026-03-08 at 02:00 local, so 02:30 never happens that day. The next run is
    // the 9th at 02:30 EDT = 06:30Z. Running at 03:00 instead would move an unattended job.
    expect(next("30 2 * * *", "2026-03-07T12:00:00Z", "America/New_York")).toBe("2026-03-09T06:30:00.000Z");
    // The control: an hour that does exist that morning resolves on the 8th.
    expect(next("30 3 * * *", "2026-03-07T12:00:00Z", "America/New_York")).toBe("2026-03-08T07:30:00.000Z");
  });

  it("picks exactly ONE instant for a wall clock the fall-back repeats (New York)", () => {
    // 01:30 on 2026-11-01 happens twice in New York. Which one is chosen matters less than that it
    // is chosen deterministically: a schedule must not run twice.
    expect(next("30 1 * * *", "2026-10-31T12:00:00Z", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
    // Asking again from just after it does not return the second occurrence of the same wall clock.
    expect(next("30 1 * * *", "2026-11-01T05:30:00Z", "America/New_York")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("refuses a zone this runtime does not know, and an invalid Date", () => {
    expect(() => nextCronRun("0 9 * * *", new Date(), "Mars/Olympus")).toThrow(/not an IANA time zone/);
    expect(() => nextCronRun("0 9 * * *", new Date(), "")).toThrow(/not an IANA time zone/);
    expect(() => nextCronRun("0 9 * * *", new Date("nope"), "UTC")).toThrow(RangeError);
  });
});

describe("Europe/Berlin across both DST changes of 2026", () => {
  // Summer time starts Sunday 29 March at 02:00 CET (01:00Z) and ends Sunday 25 October at 03:00 CEST (01:00Z).
  it("skips 02:30 on 29 March, which does not exist", () => {
    expect(runs("30 2 * * *", "2026-03-27T12:00:00Z", 3, "Europe/Berlin")).toEqual([
      "2026-03-28T01:30:00.000Z", // 02:30 CET
      "2026-03-30T00:30:00.000Z", // 02:30 CEST: the 29th is skipped
      "2026-03-31T00:30:00.000Z",
    ]);
  });

  it("keeps the wall clock across the change: 09:00 is 08:00Z before and 07:00Z after", () => {
    expect(runs("0 9 * * *", "2026-03-28T00:00:00Z", 3, "Europe/Berlin")).toEqual([
      "2026-03-28T08:00:00.000Z",
      "2026-03-29T07:00:00.000Z",
      "2026-03-30T07:00:00.000Z",
    ]);
    expect(runs("0 9 * * *", "2026-10-24T00:00:00Z", 3, "Europe/Berlin")).toEqual([
      "2026-10-24T07:00:00.000Z",
      "2026-10-25T08:00:00.000Z",
      "2026-10-26T08:00:00.000Z",
    ]);
  });

  it("runs 02:30 once on 25 October, which happens twice", () => {
    // East of UTC the guess lands after the change, so the second occurrence (CET) is the one.
    expect(runs("30 2 * * *", "2026-10-24T12:00:00Z", 2, "Europe/Berlin")).toEqual(["2026-10-25T01:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
  });

  it("does not lose that run when asked during the first pass of the repeated hour", () => {
    // 00:45Z is 02:45 CEST; 02:30 CET (01:30Z) is still ahead. Comparing wall clocks alone would skip to the 26th.
    expect(next("30 2 * * *", "2026-10-25T00:45:00Z", "Europe/Berlin")).toBe("2026-10-25T01:30:00.000Z");
  });

  it("runs each wall time of the repeated hour once: in its CET pass", () => {
    // From 02:00 CEST (00:00Z). 02:00 and 02:30 CEST (00:00Z, 00:30Z) are not used; their CET twins are.
    expect(runs("*/30 * * * *", "2026-10-25T00:00:00Z", 5, "Europe/Berlin")).toEqual([
      "2026-10-25T01:00:00.000Z",
      "2026-10-25T01:30:00.000Z",
      "2026-10-25T02:00:00.000Z",
      "2026-10-25T02:30:00.000Z",
      "2026-10-25T03:00:00.000Z",
    ]);
  });
});

describe("Asia/Ho_Chi_Minh (UTC+7, no DST)", () => {
  it("runs at the local time every day of the year", () => {
    expect(runs("0 8 * * *", "2026-03-28T00:00:00Z", 3, "Asia/Ho_Chi_Minh")).toEqual([
      "2026-03-28T01:00:00.000Z",
      "2026-03-29T01:00:00.000Z",
      "2026-03-30T01:00:00.000Z",
    ]);
    expect(next("0 8 * * *", "2026-10-25T00:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-10-25T01:00:00.000Z");
  });

  it("counts the day in the local calendar, not UTC's", () => {
    // 00:30Z on 29 November is 07:30 on Sunday in Ho Chi Minh City: the next weekday 07:00 is Monday's.
    expect(next("0 7 * * 1-5", "2026-11-29T00:30:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-30T00:00:00.000Z");
    expect(next("30 6 1 * *", "2026-11-30T12:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-30T23:30:00.000Z");
  });

  it("an hour after midnight local is the previous day in UTC", () => {
    expect(runs("0 1 * * MON", "2026-11-29T00:00:00Z", 2, "Asia/Ho_Chi_Minh")).toEqual(["2026-11-29T18:00:00.000Z", "2026-12-06T18:00:00.000Z"]);
  });
});

describe("several expressions together (one schedule option)", () => {
  it("answers the earliest of them", () => {
    const option = ["0 8 * * 1-5", "30 13 * * 1-5"];
    expect(runs(option, "2026-11-29T00:00:00Z", 4, "Asia/Ho_Chi_Minh")).toEqual([
      "2026-11-30T01:00:00.000Z",
      "2026-11-30T06:30:00.000Z",
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T06:30:00.000Z",
    ]);
  });

  it("refuses an empty list, and a list with one bad expression", () => {
    expect(() => nextCronRun([], new Date(), "UTC")).toThrow();
    expect(() => nextCronRun(["0 9 * * *", "0 9 ? * *"], new Date(), "UTC")).toThrow(/day-of-month/);
  });

  it("finds a 29 February even across 2100, which is not a leap year", () => {
    expect(next("0 0 29 2 *", "2096-03-01T00:00:00Z")).toBe("2104-02-29T00:00:00.000Z");
  });
});

describe("minCronGap", () => {
  it.each<[string | string[], number | undefined]>([
    ["* * * * *", 1],
    ["*/5 * * * *", 5],
    ["*/10 9-17 * * 1-5", 10],
    ["0,5 9 * * *", 5],
    ["50 9,10 * * *", 60],
    ["0,50 9 * * *", 50],
    ["0,50 9,10 * * *", 10],
    ["55 23,0 * * *", 60],
    ["0,55 0,23 * * *", 5],
    ["*/15 * * * *", 15],
    ["0 9 * * *", 1440],
    ["0 9 * * 1", 10080],
    [["0 9 * * *", "3 9 * * *"], 3],
    [["0 9 * * *", "0 9 * * *"], 1440],
    // Only on the days both match: 29 February that is a Monday (2044).
    [["0 0 29 2 *", "2 0 * * 1"], 2],
    // Sunday 23:58, then Monday 00:01.
    [["58 23 * * 0", "1 0 * * 1"], 3],
    // A Feb 29 only: four years apart.
    ["0 0 29 2 *", 4 * 365 * 1440 + 1440],
  ])("%j: %s minutes", (expr, minutes) => {
    expect(minCronGap(expr)?.minutes).toBe(minutes);
  });

  it("names the first two runs that close, which nextCronRun agrees are consecutive", () => {
    const gap = minCronGap(["0 0 29 2 *", "2 0 * * 1"]);
    expect(gap).toEqual({ minutes: 2, first: "2044-02-29 00:00", second: "2044-02-29 00:02" });
    expect(next(["0 0 29 2 *", "2 0 * * 1"], "2044-02-29T00:00:00Z")).toBe("2044-02-29T00:02:00.000Z");
    expect(minCronGap(["58 23 * * 0", "1 0 * * 1"])).toEqual({ minutes: 3, first: "2026-01-04 23:58", second: "2026-01-05 00:01" });
  });

  it("does not count across days on which nothing runs as a short gap", () => {
    // 23:58 on the 1st and 00:01 on the 3rd are two days apart.
    expect(minCronGap(["58 23 1 * *", "1 0 3 * *"])?.minutes).toBe(1440 + 3);
  });
});
