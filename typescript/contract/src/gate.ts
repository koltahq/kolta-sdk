import type {
  ActionClass,
  Answers,
  AskReason,
  AnswerValue,
  Level,
  Manifest,
  ManifestAction,
  Period,
  Question,
  Result,
  RuleCondition,
  ValidationError,
} from "./types.js";

/** Lowest to highest: a higher class asks more often. */
export const ACTION_CLASSES = [
  "read",
  "draft",
  "minor",
  "spend_or_send",
  "risky",
  "always_ask",
] as const satisfies readonly ActionClass[];

/** §7.1: the level from which an action of a class runs without asking; null = never. */
export const AUTO_FROM_LEVEL: Readonly<Record<ActionClass, Level | null>> = {
  read: 1,
  draft: 2,
  minor: 3,
  spend_or_send: 4,
  risky: 5,
  always_ask: null,
};

/** Throws on a class outside the six: classes also come from database rows and the gateways, where the type does not hold. */
export function classRank(actionClass: ActionClass): number {
  const rank = ACTION_CLASSES.indexOf(actionClass);
  if (rank === -1) throw new RangeError(`unknown action class "${String(actionClass)}"`);
  return rank;
}

/** "~" and "/" escaped as RFC 6901 requires. */
export function pointerToken(key: string | number): string {
  return String(key).replaceAll("~", "~0").replaceAll("/", "~1");
}

function own(answers: Readonly<Record<string, unknown>>, id: string): unknown {
  // Question ids and param names like "constructor" are valid; never read them off the prototype.
  return Object.hasOwn(answers, id) ? answers[id] : undefined;
}

/** What the form sends for a question the owner left empty or cleared. */
function unanswered(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * True when `cond.question` has an answer and, if `cond.in` is given, the
 * answer is one of it (for a multi answer: any of its values). A show_if
 * always has `in`; a rule's `if` may leave it out.
 */
export function matchesCondition(cond: RuleCondition, answers: Answers): boolean {
  const answer = own(answers, cond.question);
  if (unanswered(answer)) return false;
  if (cond.in === undefined) return true;
  const values = cond.in;
  return Array.isArray(answer) ? answer.some((v) => values.includes(v)) : values.includes(answer as string | number | boolean);
}

// ---------- decide ----------

export type GateReason = "allowed" | AskReason;

export interface GateDecision {
  decision: "run" | "ask";
  reason: GateReason;
}

export interface LimitUse {
  max: number;
  used: number;
  reserved: number;
  /** What this action would consume: 1 for unit "count", the amount param for unit "amount". */
  amount: number;
}

function within(limit: LimitUse): boolean {
  // A negative amount (the bot supplies it) or counter would make room under the limit; NaN,
  // null and Infinity would make the sum meaningless. All of them ask.
  const parts = [limit.max, limit.used, limit.reserved, limit.amount];
  const sane = parts.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
  return sane && limit.used + limit.reserved + limit.amount <= limit.max;
}

/**
 * §7.1. Class against level first, then the limits: every limit the action
 * has (one per period), and it asks when any of them would be exceeded.
 */
export function decide(input: { actionClass: ActionClass; level: number; limits?: readonly LimitUse[] }): GateDecision {
  const { actionClass, level, limits = [] } = input;
  if (!Number.isInteger(level) || level < 1 || level > 5) throw new RangeError(`level must be 1..5, got ${level}`);
  // hasOwn, not `in`: "toString" and friends are on the prototype.
  if (!Object.hasOwn(AUTO_FROM_LEVEL, actionClass)) throw new RangeError(`unknown action class "${String(actionClass)}"`);
  const from = AUTO_FROM_LEVEL[actionClass];
  if (from === null) return { decision: "ask", reason: "always_ask" };
  // level >= 1, so `from` is 2..5 whenever this is true.
  if (level < from) return { decision: "ask", reason: `needs_level_${from as 2 | 3 | 4 | 5}` };
  // §7.1: a spend_or_send action without a limit has nothing to run inside.
  if (actionClass === "spend_or_send" && limits.length === 0) return { decision: "ask", reason: "over_limit" };
  if (!limits.every(within)) return { decision: "ask", reason: "over_limit" };
  return { decision: "run", reason: "allowed" };
}

// ---------- setup ----------

export interface EffectiveLimit {
  action: string;
  per: Period;
  max: number;
  unit: "count" | "amount";
  amount_param?: string;
}

export interface EffectiveSetup {
  /** Starting level of a new hire. */
  autonomy: Level;
  classes: Record<string, ActionClass>;
  limits: EffectiveLimit[];
}

function limitOf(action: ManifestAction, per: Period, max: number): EffectiveLimit {
  const amountParam = action.limit?.amount_param;
  return {
    action: action.id,
    per,
    max,
    unit: action.limit?.unit ?? "count",
    ...(amountParam !== undefined && { amount_param: amountParam }),
  };
}

/** A max taken from an answer, made a valid limit: never below 0, whole for a count. */
function limitMax(action: ManifestAction, value: number): number {
  const max = Math.max(0, value);
  return (action.limit?.unit ?? "count") === "count" ? Math.floor(max) : max;
}

/**
 * The manifest's autonomy, classes and limits after the setup rules whose `if`
 * matches `answers` (pass the value validateAnswers returned). Rules only ever
 * make the bot ask more: a class only goes up, a limit only goes down.
 */
export function effectiveSetup(manifest: Manifest, answers: Answers): EffectiveSetup {
  const actions = manifest.actions ?? [];
  // §3: without setup.autonomy a bot is { max: 1, default: 1 }.
  const max = manifest.setup?.autonomy?.max ?? 1;
  let autonomy = Math.min(manifest.setup?.autonomy?.default ?? 1, max) as Level;
  const classes: Record<string, ActionClass> = {};
  const limits: EffectiveLimit[] = [];
  for (const action of actions) {
    classes[action.id] = action.class;
    if (action.limit) limits.push(limitOf(action, action.limit.per, action.limit.max));
  }

  for (const rule of manifest.setup?.rules ?? []) {
    if (!matchesCondition(rule.if, answers)) continue;
    const { autonomy: level, reclass, limit } = rule.then;
    if (level !== undefined) autonomy = Math.min(Math.max(level, 1), max) as Level;
    if (reclass && Object.hasOwn(classes, reclass.action)) {
      const current = classes[reclass.action] as ActionClass;
      if (classRank(reclass.class) > classRank(current)) classes[reclass.action] = reclass.class;
    }
    if (limit) {
      const action = actions.find((a) => a.id === limit.action);
      // max_from names a number question (validateManifest); any other answer there is ignored.
      const fromAnswer = limit.max_from === undefined ? undefined : own(answers, limit.max_from);
      const answer = limit.max ?? (typeof fromAnswer === "number" && Number.isFinite(fromAnswer) ? fromAnswer : undefined);
      if (!action || answer === undefined) continue;
      const value = limitMax(action, answer);
      const existing = limits.find((l) => l.action === limit.action && l.per === limit.per);
      if (existing) existing.max = Math.min(existing.max, value);
      else limits.push(limitOf(action, limit.per, value));
    }
  }
  return { autonomy, classes, limits };
}

/** The JS type of an answer to a question that has no options. */
export const ANSWER_TYPE = { text: "string", number: "number", toggle: "boolean" } as const;

function answerError(q: Question, value: unknown): ValidationError | undefined {
  const at = `/${pointerToken(q.id)}`;
  switch (q.type) {
    case "single":
      return typeof value === "string" && q.options.some((o) => o.value === value)
        ? undefined
        : { at, message: "must be one of the options" };
    case "multi": {
      if (!Array.isArray(value)) return { at, message: "must be a list of options" };
      const bad = value.findIndex((v, j) => !q.options.some((o) => o.value === v) || value.indexOf(v) !== j);
      return bad === -1 ? undefined : { at: `${at}/${bad}`, message: "must be one of the options, once" };
    }
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return { at, message: "must be a number" };
      if (q.integer === true && !Number.isInteger(value)) return { at, message: "must be a whole number" };
      if (q.min !== undefined && value < q.min) return { at, message: `must be at least ${q.min}` };
      if (q.max !== undefined && value > q.max) return { at, message: `must be at most ${q.max}` };
      return undefined;
    default:
      return typeof value === ANSWER_TYPE[q.type] ? undefined : { at, message: `must be a ${ANSWER_TYPE[q.type]}` };
  }
}

/**
 * Setup answers against the manifest's questions. Questions are read in order;
 * one hidden by its show_if is not required and its answer is dropped. The
 * value returned holds only the answers of visible, answered questions.
 */
export function validateAnswers(manifest: Manifest, answers: unknown): Result<Answers> {
  if (typeof answers !== "object" || answers === null || Array.isArray(answers)) {
    return { ok: false, errors: [{ at: "", message: "must be an object" }] };
  }
  const given = answers as Record<string, unknown>;
  const questions = manifest.setup?.questions ?? [];
  const errors: ValidationError[] = [];
  for (const key of Object.keys(given)) {
    if (!questions.some((q) => q.id === key)) errors.push({ at: `/${pointerToken(key)}`, message: "is not a question" });
  }
  const value: Answers = {};
  for (const q of questions) {
    if (q.show_if && !matchesCondition(q.show_if, value)) continue;
    const answer = Object.hasOwn(given, q.id) ? given[q.id] : undefined;
    if (unanswered(answer)) {
      if (q.required) errors.push({ at: `/${pointerToken(q.id)}`, message: "is required" });
      continue;
    }
    const problem = answerError(q, answer);
    if (problem) errors.push(problem);
    else value[q.id] = answer as AnswerValue;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

// ---------- params ----------

export type ParamsCheck =
  | { ok: true; action: ManifestAction }
  | { ok: false; reason: "unknown_action" }
  | {
      ok: false;
      reason: "invalid_params";
      /** Params marked required that are absent. */
      missing: string[];
      /** The amount param of an amount limit, when its value is not a number of at least 0. */
      badAmount?: string;
    };

/**
 * §3 Params and §7.1: the params of a request for `actionId` against the
 * Manifest. Params the Manifest does not declare are allowed, and any JSON
 * value is; a param marked required must be present (null counts), and the
 * amount of an amount-limited action must be a number of at least 0.
 */
export function checkParams(manifest: Manifest, actionId: string, params: Readonly<Record<string, unknown>>): ParamsCheck {
  const action = manifest.actions?.find((a) => a.id === actionId);
  if (!action) return { ok: false, reason: "unknown_action" };
  const missing = (action.params ?? []).filter((p) => p.required && !Object.hasOwn(params, p.name)).map((p) => p.name);
  const amountParam = action.limit?.unit === "amount" ? action.limit.amount_param : undefined;
  const amount = amountParam === undefined ? undefined : own(params, amountParam);
  const badAmount =
    amountParam !== undefined && !(typeof amount === "number" && Number.isFinite(amount) && amount >= 0) ? amountParam : undefined;
  if (missing.length === 0 && badAmount === undefined) return { ok: true, action };
  return { ok: false, reason: "invalid_params", missing, ...(badAmount !== undefined && { badAmount }) };
}

// ---------- limit periods ----------

function zoned(t: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(t);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

function offsetAt(t: number, timeZone: string): number {
  const p = zoned(t, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/** The first instant of local date y-m-d in `timeZone`. */
function startOfLocalDay(year: number, month: number, day: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day);
  const first = wall - offsetAt(wall, timeZone);
  const candidates = [first, wall - offsetAt(first, timeZone)];
  // Where a DST change skips or repeats midnight, one candidate falls on the previous day.
  const sameDay = candidates.filter((t) => {
    const p = zoned(t, timeZone);
    return p.year === year && p.month === month && p.day === day;
  });
  return new Date(Math.min(...(sameDay.length > 0 ? sameDay : candidates)));
}

/** Start of the day, week (Monday) or month that contains `now`, in the owner's time zone, as a UTC instant. */
export function periodStart(per: Period, now: Date, timeZone: string): Date {
  const local = zoned(now.getTime(), timeZone);
  if (per === "month") return startOfLocalDay(local.year, local.month, 1, timeZone);
  if (per === "day") return startOfLocalDay(local.year, local.month, local.day, timeZone);
  if (per !== "week") throw new RangeError(`unknown period "${String(per)}"`);
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return startOfLocalDay(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), timeZone);
}
