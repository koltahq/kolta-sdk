// setup.rules[].then is the protocol's own field name (§3). It holds an object,
// never a function, so these rules are not thenables when awaited.
/* oxlint-disable unicorn/no-thenable */
import { describe, expect, it } from "vitest";
import {
  ACTION_CLASSES,
  AUTO_FROM_LEVEL,
  callyManifest,
  checkParams,
  classRank,
  decide,
  effectiveSetup,
  hireFixture,
  matchesCondition,
  minimalManifest,
  periodStart,
  remiHireFixture,
  remiManifest,
  validateAnswers,
  validateManifest,
  type ActionClass,
  type Manifest,
  type Rule,
} from "../src/index.js";

describe("decide", () => {
  // Protocol §7.1, written out cell by cell: levels 1..5.
  const TABLE: Record<ActionClass, string[]> = {
    read: ["run", "run", "run", "run", "run"],
    draft: ["needs_level_2", "run", "run", "run", "run"],
    minor: ["needs_level_3", "needs_level_3", "run", "run", "run"],
    spend_or_send: ["needs_level_4", "needs_level_4", "needs_level_4", "run", "run"],
    risky: ["needs_level_5", "needs_level_5", "needs_level_5", "needs_level_5", "run"],
    always_ask: ["always_ask", "always_ask", "always_ask", "always_ask", "always_ask"],
  };
  const inside = { max: 20, used: 3, reserved: 1, amount: 1 };

  it("knows the classes in order and the level each runs from", () => {
    expect(ACTION_CLASSES).toEqual(["read", "draft", "minor", "spend_or_send", "risky", "always_ask"]);
    expect(AUTO_FROM_LEVEL).toEqual({ read: 1, draft: 2, minor: 3, spend_or_send: 4, risky: 5, always_ask: null });
  });

  const cells = ACTION_CLASSES.flatMap((actionClass) =>
    [1, 2, 3, 4, 5].map((level) => [actionClass, level, TABLE[actionClass][level - 1] ?? ""] as const),
  );
  it.each(cells)("%s at level %i: %s", (actionClass, level, expected) => {
    const want = expected === "run" ? { decision: "run", reason: "allowed" } : { decision: "ask", reason: expected };
    expect(decide({ actionClass, level, limits: [inside] })).toEqual(want);
    if (actionClass !== "spend_or_send") expect(decide({ actionClass, level })).toEqual(want);
  });

  it("runs exactly at the limit and asks one over it", () => {
    const at = (used: number, reserved: number, amount: number) =>
      decide({ actionClass: "spend_or_send", level: 4, limits: [{ max: 20, used, reserved, amount }] });
    expect(at(19, 0, 1)).toEqual({ decision: "run", reason: "allowed" });
    expect(at(17, 2, 1)).toEqual({ decision: "run", reason: "allowed" });
    expect(at(20, 0, 1)).toEqual({ decision: "ask", reason: "over_limit" });
    expect(at(18, 2, 1)).toEqual({ decision: "ask", reason: "over_limit" });
  });

  it("counts amounts for an amount limit", () => {
    const at = (amount: number) =>
      decide({ actionClass: "spend_or_send", level: 5, limits: [{ max: 2000000, used: 1500000, reserved: 0, amount }] });
    expect(at(500000).decision).toBe("run");
    expect(at(500001)).toEqual({ decision: "ask", reason: "over_limit" });
  });

  it("asks over the limit at every level, for every class with a limit", () => {
    const over = { max: 5, used: 5, reserved: 0, amount: 1 };
    expect(decide({ actionClass: "read", level: 1, limits: [over] })).toEqual({ decision: "ask", reason: "over_limit" });
    expect(decide({ actionClass: "minor", level: 5, limits: [over] })).toEqual({ decision: "ask", reason: "over_limit" });
    expect(decide({ actionClass: "risky", level: 5, limits: [over] })).toEqual({ decision: "ask", reason: "over_limit" });
  });

  it("asks when any of an action's limits would be exceeded (§3 Limits: one per period)", () => {
    const day = { max: 8, used: 2, reserved: 0, amount: 1 };
    const week = { max: 60, used: 59, reserved: 1, amount: 1 };
    expect(decide({ actionClass: "spend_or_send", level: 4, limits: [day] })).toEqual({ decision: "run", reason: "allowed" });
    expect(decide({ actionClass: "spend_or_send", level: 4, limits: [day, week] })).toEqual({ decision: "ask", reason: "over_limit" });
    expect(decide({ actionClass: "spend_or_send", level: 4, limits: [week, day] })).toEqual({ decision: "ask", reason: "over_limit" });
    expect(decide({ actionClass: "spend_or_send", level: 4, limits: [day, { ...week, used: 10 }] })).toEqual({ decision: "run", reason: "allowed" });
  });

  it("asks for spend_or_send without a limit, even at level 5", () => {
    expect(decide({ actionClass: "spend_or_send", level: 5 })).toEqual({ decision: "ask", reason: "over_limit" });
    expect(decide({ actionClass: "spend_or_send", level: 5, limits: [] })).toEqual({ decision: "ask", reason: "over_limit" });
  });

  it("reports the level before the limit", () => {
    const over = { max: 5, used: 5, reserved: 0, amount: 1 };
    expect(decide({ actionClass: "minor", level: 2, limits: [over] })).toEqual({ decision: "ask", reason: "needs_level_3" });
  });

  it("asks when a counter is not a number", () => {
    expect(decide({ actionClass: "minor", level: 5, limits: [{ max: 5, used: Number.NaN, reserved: 0, amount: 1 }] }).decision).toBe("ask");
  });

  it("refuses a level outside 1..5", () => {
    for (const level of [0, 6, 2.5, Number.NaN]) expect(() => decide({ actionClass: "read", level })).toThrow(RangeError);
  });

  it("refuses a class outside the six, at every level, including names on Object.prototype", () => {
    // Classes also come from database rows and the gateways, where the type does not hold.
    for (const actionClass of ["bogus", undefined, "Read", "spend", "", "toString", "constructor", "__proto__"]) {
      for (const level of [1, 5]) {
        expect(() => decide({ actionClass: actionClass as ActionClass, level })).toThrow(RangeError);
      }
    }
    expect(() => classRank("destructive" as ActionClass)).toThrow(RangeError);
    expect(classRank("read")).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a negative amount", { max: 100, used: 150, reserved: 0, amount: -50 }],
    ["an amount of -Infinity", { max: 100, used: 1e9, reserved: 0, amount: Number.NEGATIVE_INFINITY }],
    ["a null amount", { max: 100, used: 100, reserved: 0, amount: null }],
    ["a negative used", { max: 100, used: -5, reserved: 0, amount: 1 }],
    ["a negative reserved", { max: 100, used: 100, reserved: -1, amount: 1 }],
    ["an infinite max", { max: Number.POSITIVE_INFINITY, used: 0, reserved: 0, amount: 1 }],
    ["an amount given as text", { max: 100, used: 0, reserved: 0, amount: "1" }],
  ])("asks, never runs, on %s", (_, limit) => {
    for (const level of [4, 5]) {
      expect(decide({ actionClass: "spend_or_send", level, limits: [limit as never] })).toEqual({ decision: "ask", reason: "over_limit" });
    }
  });
});

function withRules(rules: Rule[], extra: Partial<Manifest> = {}): Manifest {
  return {
    ...minimalManifest,
    setup: {
      questions: [
        { id: "a", type: "toggle", label: "A" },
        { id: "b", type: "toggle", label: "B" },
        { id: "cap", type: "number", label: "Cap" },
      ],
      autonomy: { max: 4, default: 2 },
      rules,
    },
    actions: [
      { id: "send", title: "Send", class: "spend_or_send", via: "bot", limit: { per: "day", max: 10 } },
      { id: "edit", title: "Edit", class: "minor", via: "bot" },
      {
        id: "pay",
        title: "Pay",
        class: "spend_or_send",
        via: "bot",
        params: [{ name: "amount", label: "Amount", type: "money" }],
        limit: { per: "month", max: 500, unit: "amount", amount_param: "amount" },
      },
    ],
    ...extra,
  };
}
const yes = (question: string) => ({ question, in: [true] });

/** The weekly limit of `action` when a rule takes its max from the number answer `cap`. */
function weeklyMaxFromCap(action: string, cap: number): number | undefined {
  const rule = { if: yes("a"), then: { limit: { action, per: "week" as const, max_from: "cap" } } };
  return effectiveSetup(withRules([rule]), { a: true, cap }).limits.find((l) => l.action === action && l.per === "week")?.max;
}

describe("effectiveSetup", () => {
  it("gives a Cally hire exactly the limits it carries", () => {
    const setup = effectiveSetup(callyManifest, hireFixture.config);
    expect(setup.autonomy).toBe(2);
    expect(setup.classes.send_invite).toBe("spend_or_send");
    expect(setup.limits.map(({ action, per, max }) => ({ action, per, max }))).toEqual(
      hireFixture.limits.map(({ action, per, max }) => ({ action, per, max })),
    );
    expect(setup.limits.find((l) => l.action === "book_room")).toEqual({
      action: "book_room",
      per: "month",
      max: 2000000,
      unit: "amount",
      amount_param: "cost",
    });
  });

  it("gives a Remi hire exactly the limits it carries: two for send_outreach, one per period", () => {
    const answers = validateAnswers(remiManifest, remiHireFixture.config);
    expect(answers).toEqual({ ok: true, value: remiHireFixture.config });
    const setup = effectiveSetup(remiManifest, remiHireFixture.config);
    expect(setup.autonomy).toBe(remiHireFixture.autonomy);
    expect(setup.limits.map(({ action, per, max }) => ({ action, per, max }))).toEqual(
      remiHireFixture.limits.map(({ action, per, max }) => ({ action, per, max })),
    );
    // The daily limit came from the number answer through a rule without "in".
    expect(effectiveSetup(remiManifest, { ...remiHireFixture.config, daily_outreach: 3 }).limits[0]?.max).toBe(3);
  });

  it("applies Cally's rules for an owner who wants to be asked and is careful", () => {
    const answers = validateAnswers(callyManifest, {
      calendar: "outlook",
      work_hours: "9-18",
      invite_external: "ask",
      daily_cap: 5, // hidden by show_if, so dropped, so rule 1 does not apply
      careful: true,
    });
    if (!answers.ok) throw new Error(JSON.stringify(answers.errors));
    expect(answers.value).not.toHaveProperty("daily_cap");
    const setup = effectiveSetup(callyManifest, answers.value);
    expect(setup.autonomy).toBe(1);
    expect(setup.classes.send_invite).toBe("always_ask");
    expect(setup.classes.cancel_event).toBe("risky");
    expect(setup.limits.find((l) => l.action === "send_invite")?.max).toBe(20);
    expect(setup.limits.find((l) => l.action === "create_event")?.max).toBe(10);
  });

  it("starts from the manifest when no rule matches", () => {
    const setup = effectiveSetup(withRules([{ if: yes("a"), then: { autonomy: 1 } }]), { a: false });
    expect(setup).toEqual({
      autonomy: 2,
      classes: { send: "spend_or_send", edit: "minor", pay: "spend_or_send" },
      limits: [
        { action: "send", per: "day", max: 10, unit: "count" },
        { action: "pay", per: "month", max: 500, unit: "amount", amount_param: "amount" },
      ],
    });
  });

  it("defaults to level 1 of 1 and no limits for a manifest without setup or actions", () => {
    expect(effectiveSetup(minimalManifest, {})).toEqual({ autonomy: 1, classes: {}, limits: [] });
  });

  it("clamps a rule's level to 1 when setup.autonomy is absent (§3: { max: 1, default: 1 })", () => {
    const manifest: Manifest = {
      ...minimalManifest,
      setup: { questions: [{ id: "a", type: "toggle", label: "A" }], rules: [{ if: yes("a"), then: { autonomy: 3 } }] },
    };
    expect(effectiveSetup(manifest, { a: true }).autonomy).toBe(1);
  });

  it("applies rules in order: the last autonomy wins", () => {
    const one = { if: yes("a"), then: { autonomy: 1 as const } };
    const three = { if: yes("b"), then: { autonomy: 3 as const } };
    expect(effectiveSetup(withRules([one, three]), { a: true, b: true }).autonomy).toBe(3);
    expect(effectiveSetup(withRules([three, one]), { a: true, b: true }).autonomy).toBe(1);
  });

  it("clamps the starting level to autonomy.max", () => {
    expect(effectiveSetup(withRules([{ if: yes("a"), then: { autonomy: 5 } }]), { a: true }).autonomy).toBe(4);
    // A manifest validateManifest would refuse still never starts above max.
    const manifest: Manifest = { ...minimalManifest, setup: { autonomy: { max: 3, default: 5 } } };
    expect(effectiveSetup(manifest, {}).autonomy).toBe(3);
  });

  it("raises classes and ignores a rule that would lower one", () => {
    const lower = { if: yes("a"), then: { reclass: { action: "send", class: "minor" as const } } };
    expect(validateManifest(withRules([lower])).ok).toBe(false);
    expect(effectiveSetup(withRules([lower]), { a: true }).classes.send).toBe("spend_or_send");

    const toRisky = { if: yes("a"), then: { reclass: { action: "edit", class: "risky" as const } } };
    const toAlways = { if: yes("b"), then: { reclass: { action: "edit", class: "always_ask" as const } } };
    expect(effectiveSetup(withRules([toRisky, toAlways]), { a: true, b: true }).classes.edit).toBe("always_ask");
    expect(effectiveSetup(withRules([toAlways, toRisky]), { a: true, b: true }).classes.edit).toBe("always_ask");
  });

  it("tightens a limit but never loosens it", () => {
    const limit = (max: number) => ({ if: yes("a"), then: { limit: { action: "send", per: "day" as const, max } } });
    expect(effectiveSetup(withRules([limit(4)]), { a: true }).limits[0]?.max).toBe(4);
    expect(effectiveSetup(withRules([limit(50)]), { a: true }).limits[0]?.max).toBe(10);
    expect(effectiveSetup(withRules([limit(4), limit(6)]), { a: true }).limits[0]?.max).toBe(4);
  });

  it("takes max_from from a number answer, and skips it when unanswered", () => {
    const rule = { if: yes("a"), then: { limit: { action: "send", per: "day" as const, max_from: "cap" } } };
    expect(effectiveSetup(withRules([rule]), { a: true, cap: 3 }).limits[0]?.max).toBe(3);
    expect(effectiveSetup(withRules([rule]), { a: true }).limits[0]?.max).toBe(10);
  });

  it("applies a rule without in whenever its question has an answer", () => {
    const rule = { if: { question: "cap" }, then: { limit: { action: "send", per: "day" as const, max_from: "cap" } } };
    expect(validateManifest(withRules([rule])).ok).toBe(true);
    expect(effectiveSetup(withRules([rule]), { cap: 4 }).limits[0]?.max).toBe(4);
    expect(effectiveSetup(withRules([rule]), { cap: 0 }).limits[0]?.max).toBe(0);
    expect(effectiveSetup(withRules([rule]), {}).limits[0]?.max).toBe(10);
  });

  it("ignores a max_from answer that is not a number", () => {
    const rule = { if: { question: "cap" }, then: { limit: { action: "send", per: "day" as const, max_from: "cap" } } };
    expect(effectiveSetup(withRules([rule]), { cap: "4" }).limits[0]?.max).toBe(10);
  });

  it("makes a max_from answer a valid limit: never below 0, whole for a count", () => {
    expect(weeklyMaxFromCap("send", -5)).toBe(0);
    expect(weeklyMaxFromCap("send", 2.5)).toBe(2);
    expect(weeklyMaxFromCap("pay", 2.5)).toBe(2.5);
    expect(weeklyMaxFromCap("pay", -1)).toBe(0);
  });

  it("adds a limit for another period, or for an action without one, with the action's unit", () => {
    const weekly = { if: yes("a"), then: { limit: { action: "pay", per: "week" as const, max: 200 } } };
    const edits = { if: yes("a"), then: { limit: { action: "edit", per: "day" as const, max: 3 } } };
    const setup = effectiveSetup(withRules([weekly, edits]), { a: true });
    expect(setup.limits).toContainEqual({ action: "pay", per: "month", max: 500, unit: "amount", amount_param: "amount" });
    expect(setup.limits).toContainEqual({ action: "pay", per: "week", max: 200, unit: "amount", amount_param: "amount" });
    expect(setup.limits).toContainEqual({ action: "edit", per: "day", max: 3, unit: "count" });
  });
});

describe("validateAnswers", () => {
  const valid = hireFixture.config;

  it("accepts the Cally hire's config as is", () => {
    expect(validateAnswers(callyManifest, valid)).toEqual({ ok: true, value: valid });
  });

  it("requires required questions", () => {
    const { calendar: _, ...rest } = valid;
    expect(validateAnswers(callyManifest, rest)).toEqual({ ok: false, errors: [{ at: "/calendar", message: "is required" }] });
    expect(validateAnswers(callyManifest, { ...valid, calendar: "" })).toEqual({
      ok: false,
      errors: [{ at: "/calendar", message: "is required" }],
    });
  });

  it("does not require a question hidden by show_if, and drops its answer", () => {
    const { daily_cap: _, ...rest } = valid;
    expect(validateAnswers(callyManifest, { ...rest, invite_external: "ask" }).ok).toBe(true);
    const result = validateAnswers(callyManifest, { ...valid, invite_external: "ask", invite_note: "Chào bạn" });
    expect(result.ok && result.value).toEqual({ ...rest, invite_external: "ask" });
  });

  it("hides a question whose show_if names a hidden question", () => {
    const manifest: Manifest = {
      ...minimalManifest,
      setup: {
        questions: [
          { id: "mode", type: "single", label: "Mode", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
          { id: "detail", type: "toggle", label: "Detail", show_if: { question: "mode", in: ["y"] } },
          { id: "depth", type: "number", label: "Depth", required: true, show_if: { question: "detail", in: [true] } },
        ],
      },
    };
    expect(validateAnswers(manifest, { mode: "x", detail: true })).toEqual({ ok: true, value: { mode: "x" } });
    expect(validateAnswers(manifest, { mode: "y", detail: true })).toEqual({
      ok: false,
      errors: [{ at: "/depth", message: "is required" }],
    });
  });

  it("enforces a number question's min and max", () => {
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 1 }).ok).toBe(true);
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 20 }).ok).toBe(true);
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 0 })).toEqual({
      ok: false,
      errors: [{ at: "/daily_cap", message: "must be at least 1" }],
    });
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 21 })).toEqual({
      ok: false,
      errors: [{ at: "/daily_cap", message: "must be at most 20" }],
    });
    expect(validateAnswers(callyManifest, { ...valid, buffer_min: -1 }).ok).toBe(false);
  });

  it("refuses a fraction for a question marked integer (§3 Questions), and only then", () => {
    // daily_cap says integer: true.
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 7 }).ok).toBe(true);
    expect(validateAnswers(callyManifest, { ...valid, daily_cap: 2.5 })).toEqual({
      ok: false,
      errors: [{ at: "/daily_cap", message: "must be a whole number" }],
    });
    const fractions: Manifest = {
      ...minimalManifest,
      setup: { questions: [{ id: "hours", type: "number", label: "Giờ", min: 0, max: 24 }] },
    };
    expect(validateAnswers(fractions, { hours: 2.5 })).toEqual({ ok: true, value: { hours: 2.5 } });
    expect(validateAnswers({ ...fractions, setup: { questions: [{ id: "hours", type: "number", label: "Giờ", integer: false }] } }, { hours: 2.5 }).ok).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a choice that is not an option", { calendar: "icloud" }, "/calendar"],
    ["a number given as text", { buffer_min: "10" }, "/buffer_min"],
    ["a number that is not finite", { buffer_min: Number.POSITIVE_INFINITY }, "/buffer_min"],
    ["a toggle given as text", { careful: "yes" }, "/careful"],
    ["a multi answer that is not a list", { focus_days: "fri" }, "/focus_days"],
    ["a multi value that is not an option", { focus_days: ["fri", "sun"] }, "/focus_days/1"],
    ["a multi value given twice", { focus_days: ["fri", "fri"] }, "/focus_days/1"],
    ["a text answer that is a number", { invite_note: 5 }, "/invite_note"],
    ["an answer to no question", { colour: "blue" }, "/colour"],
    ["an answer key with a slash", { "a/b": 1 }, "/a~1b"],
  ])("rejects %s", (_, change, at) => {
    const result = validateAnswers(callyManifest, { ...valid, ...change });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual([at]);
  });

  it("rejects answers that are not an object", () => {
    for (const answers of [null, [], "x"]) {
      expect(validateAnswers(callyManifest, answers)).toEqual({ ok: false, errors: [{ at: "", message: "must be an object" }] });
    }
  });

  it("never reads an answer off Object.prototype", () => {
    const manifest: Manifest = {
      ...minimalManifest,
      setup: { questions: [{ id: "constructor", type: "text", label: "X", required: true }] },
    };
    expect(validateAnswers(manifest, {})).toEqual({ ok: false, errors: [{ at: "/constructor", message: "is required" }] });
  });
});

describe("matchesCondition", () => {
  it("without in: whenever the question has an answer", () => {
    expect(matchesCondition({ question: "cap" }, { cap: 0 })).toBe(true);
    expect(matchesCondition({ question: "cap" }, { cap: false })).toBe(true);
    expect(matchesCondition({ question: "cap" }, {})).toBe(false);
    // What the form sends for a cleared answer is no answer.
    expect(matchesCondition({ question: "cap" }, { cap: "" })).toBe(false);
    expect(matchesCondition({ question: "cap" }, { cap: [] })).toBe(false);
  });

  it("with in: one of the values, any of a multi answer", () => {
    expect(matchesCondition({ question: "days", in: ["fri"] }, { days: ["mon", "fri"] })).toBe(true);
    expect(matchesCondition({ question: "days", in: ["sat"] }, { days: ["mon", "fri"] })).toBe(false);
    expect(matchesCondition({ question: "on", in: [true] }, { on: false })).toBe(false);
    expect(matchesCondition({ question: "toString", in: ["x"] }, {})).toBe(false);
  });
});

describe("checkParams", () => {
  const request = { to: ["an@example.com"], start: "2026-12-03T07:00:00Z" };

  it("accepts the required params, undeclared ones, and any JSON value", () => {
    const result = checkParams(callyManifest, "send_invite", { ...request, conference: { provider: "google_meet" }, tags: null });
    expect(result).toMatchObject({ ok: true, action: { id: "send_invite" } });
    expect(checkParams(callyManifest, "send_invite", { to: { weird: [1, 2] }, start: 5 }).ok).toBe(true);
  });

  it("names the required params that are missing; null counts as present", () => {
    expect(checkParams(callyManifest, "send_invite", { message: "Chào An" })).toEqual({
      ok: false,
      reason: "invalid_params",
      missing: ["to", "start"],
    });
    expect(checkParams(callyManifest, "send_invite", { to: null, start: null }).ok).toBe(true);
  });

  it("never reads a param off Object.prototype", () => {
    const manifest: Manifest = {
      ...minimalManifest,
      actions: [{ id: "a", title: "A", class: "read", via: "bot", params: [{ name: "constructor", label: "C", type: "text", required: true }] }],
    };
    expect(checkParams(manifest, "a", {})).toEqual({ ok: false, reason: "invalid_params", missing: ["constructor"] });
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["negative", -1],
    ["text", "500000"],
    ["null", null],
    ["infinite", Number.POSITIVE_INFINITY],
  ])("refuses an amount that is %s (§7.1)", (_, cost) => {
    const params = { room: "A1", start: "2026-12-03T07:00:00Z", ...(cost !== undefined && { cost }) };
    expect(checkParams(callyManifest, "book_room", params)).toEqual({
      ok: false,
      reason: "invalid_params",
      missing: cost === undefined ? ["cost"] : [],
      badAmount: "cost",
    });
  });

  it("accepts an amount of 0 and a fraction", () => {
    for (const cost of [0, 125000.5]) expect(checkParams(callyManifest, "book_room", { room: "A1", start: "x", cost }).ok).toBe(true);
  });

  it("reports an action the Manifest does not have", () => {
    expect(checkParams(callyManifest, "send_fax", {})).toEqual({ ok: false, reason: "unknown_action" });
    expect(checkParams(callyManifest, "toString", {})).toEqual({ ok: false, reason: "unknown_action" });
  });
});

describe("periodStart", () => {
  const start = (per: "day" | "week" | "month", now: string, zone: string) =>
    periodStart(per, new Date(now), zone).toISOString();

  it("Asia/Ho_Chi_Minh (UTC+7, no DST)", () => {
    // 2026-11-30 03:00 local, a Monday.
    expect(start("day", "2026-11-29T20:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-29T17:00:00.000Z");
    expect(start("week", "2026-11-29T20:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-29T17:00:00.000Z");
    expect(start("month", "2026-11-29T20:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-10-31T17:00:00.000Z");
    // 2026-11-29 23:59:59 local, a Sunday: still the week that began Monday 23 November.
    expect(start("day", "2026-11-29T16:59:59Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-28T17:00:00.000Z");
    expect(start("week", "2026-11-29T16:59:59Z", "Asia/Ho_Chi_Minh")).toBe("2026-11-22T17:00:00.000Z");
    // New year: 2027-01-01 00:30 local.
    expect(start("month", "2026-12-31T17:30:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-12-31T17:00:00.000Z");
  });

  it("Europe/Berlin across the change to summer time (29 March 2026)", () => {
    expect(start("day", "2026-03-29T12:00:00Z", "Europe/Berlin")).toBe("2026-03-28T23:00:00.000Z");
    expect(start("day", "2026-03-30T12:00:00Z", "Europe/Berlin")).toBe("2026-03-29T22:00:00.000Z");
    // Sunday 29 March belongs to the week of Monday 23 March, which began in winter time.
    expect(start("week", "2026-03-29T12:00:00Z", "Europe/Berlin")).toBe("2026-03-22T23:00:00.000Z");
    expect(start("week", "2026-04-01T10:00:00Z", "Europe/Berlin")).toBe("2026-03-29T22:00:00.000Z");
    expect(start("month", "2026-04-15T10:00:00Z", "Europe/Berlin")).toBe("2026-03-31T22:00:00.000Z");
    expect(start("month", "2026-03-31T21:59:59Z", "Europe/Berlin")).toBe("2026-02-28T23:00:00.000Z");
  });

  it("Europe/Berlin across the change back (25 October 2026)", () => {
    expect(start("day", "2026-10-25T12:00:00Z", "Europe/Berlin")).toBe("2026-10-24T22:00:00.000Z");
    expect(start("week", "2026-10-25T12:00:00Z", "Europe/Berlin")).toBe("2026-10-18T22:00:00.000Z");
    expect(start("week", "2026-10-27T12:00:00Z", "Europe/Berlin")).toBe("2026-10-25T23:00:00.000Z");
    expect(start("month", "2026-11-02T12:00:00Z", "Europe/Berlin")).toBe("2026-10-31T23:00:00.000Z");
  });

  it("starts the week on Monday at local midnight", () => {
    // Monday 30 March 2026 00:00 in Berlin is its own week start.
    expect(start("week", "2026-03-29T22:00:00Z", "Europe/Berlin")).toBe("2026-03-29T22:00:00.000Z");
    expect(start("week", "2026-03-29T21:59:59Z", "Europe/Berlin")).toBe("2026-03-22T23:00:00.000Z");
  });

  it("uses the first instant of a day whose midnight does not exist", () => {
    // America/Santiago skips 00:00–01:00 on 6 September 2026; the day starts at 01:00 (UTC-3).
    expect(start("day", "2026-09-06T12:00:00Z", "America/Santiago")).toBe("2026-09-06T04:00:00.000Z");
  });

  it("throws on an unknown time zone", () => {
    expect(() => periodStart("day", new Date(), "Mars/Olympus")).toThrow(RangeError);
  });

  it("throws on an unknown period instead of using the week", () => {
    expect(() => periodStart("year" as "day", new Date(), "UTC")).toThrow(RangeError);
  });
});
