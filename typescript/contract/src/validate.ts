import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import manifestSchema from "../schema/manifest.schema.json" with { type: "json" };
import eventsSchema from "../schema/events.schema.json" with { type: "json" };
import botEventsSchema from "../schema/bot-events.schema.json" with { type: "json" };
import botApiSchema from "../schema/bot-api.schema.json" with { type: "json" };
import { AJV_OPTIONS, formats } from "./ajv-shared.js";
import { cronError, minCronGap } from "./cron.js";
import { toErrors } from "./errors.js";
import { ANSWER_TYPE, classRank, pointerToken } from "./gate.js";
import type {
  Action,
  ActionRequest,
  ActionResponse,
  ActionResult,
  ActionResultAccepted,
  BotEvent,
  Card,
  ColumnType,
  ErrorBody,
  EventBatch,
  EventsAccepted,
  FileUploaded,
  GatewayCallAnswer,
  GatewayCallRequest,
  Hire,
  HireList,
  HireToken,
  Jwks,
  KoltaEvent,
  Manifest,
  Me,
  Question,
  Result,
  RuleCondition,
  ValidationError,
  ViewActionAnswer,
  ViewQueryAnswer,
} from "./types.js";

const BASE = "https://kolta.bot/schema/v1/";

/** §3 Schedule: an option may not fire more often than every 5 minutes. */
const MIN_CRON_GAP_MINUTES = 5;

// Built on first use: ajv generates code with `new Function`, which some
// runtimes (Cloudflare Workers, strict CSP) forbid. Importing this package for
// signatures alone must still work there; a bot reads what Kolta sends with
// the parse* readers of receive.ts, which compile nothing.
let instance: Ajv2020 | undefined;
function ajv(): Ajv2020 {
  if (instance) return instance;
  const built = new Ajv2020(AJV_OPTIONS);
  for (const [name, format] of Object.entries(formats)) built.addFormat(name, format);
  built.addSchema([manifestSchema, eventsSchema, botEventsSchema, botApiSchema]);
  // Cached only once complete: a failure here (an EvalError where code
  // generation is off) must be thrown again, not turn into "not loaded".
  instance = built;
  return built;
}

/** A body exactly as v1 defines it. */
function validator<T>(ref: string): (value: unknown) => Result<T> {
  return (value) => {
    // ajv compiles on first use and caches. None of these schemas is $async.
    const validate = ajv().getSchema<T>(BASE + ref) as ValidateFunction<T> | undefined;
    if (!validate) throw new Error(`schema ${ref} is not loaded`);
    return validate(value) ? { ok: true, value } : { ok: false, errors: toErrors(validate.errors ?? []) };
  };
}

/** A schema validator followed by a check the schema cannot express, run only on a value the schema accepts. */
function andThen<T>(validate: (value: unknown) => Result<T>, check: (value: T) => ValidationError[]): (value: unknown) => Result<T> {
  return (value) => {
    const result = validate(value);
    if (!result.ok) return result;
    const errors = check(result.value);
    return errors.length > 0 ? { ok: false, errors } : result;
  };
}

const api = (def: string) => `bot-api.schema.json#/$defs/${def}`;

type Report = (at: string, message: string) => void;

function collect(run: (report: Report) => void): ValidationError[] {
  const errors: ValidationError[] = [];
  run((at, message) => {
    errors.push({ at, message });
  });
  return errors;
}

function unique<T>(items: readonly T[] | undefined, at: string, key: keyof T & string, report: Report): void {
  const first = new Map<unknown, number>();
  items?.forEach((item, i) => {
    const value = item[key];
    const seen = first.get(value);
    if (seen === undefined) first.set(value, i);
    else report(`${at}/${i}/${key}`, `duplicate ${key} "${String(value)}" (first at ${at}/${seen}/${key})`);
  });
}

/** §3 Ids: a button id is unique within its card. */
function buttonErrors(events: readonly BotEvent[], at: (i: number) => string): ValidationError[] {
  return collect((report) => {
    events.forEach((event, i) => {
      const cards: readonly Card[] = event.type === "message.complete" || event.type === "report" ? (event.cards ?? []) : [];
      cards.forEach((card, c) => unique(card.buttons, `${at(i)}/cards/${c}/buttons`, "id", report));
    });
  });
}

/** Schema only. validateManifest adds the cross-reference checks. */
export const validateManifestShape = validator<Manifest>("manifest.schema.json");
/** An event exactly as v1 defines it, for Kolta checking what it sends. A bot uses parseEvent. */
export const validateEvent = validator<KoltaEvent>("events.schema.json");
export const validateBotEvent = andThen(validator<BotEvent>("bot-events.schema.json"), (event) => buttonErrors([event], () => ""));
/** POST /hires/{hire_id}/events body, and the inline JSON answer to an event. */
export const validateEventBatch = andThen(validator<EventBatch>(api("EventBatch")), (batch) =>
  buttonErrors(batch.events, (i) => `/events/${i}`),
);
export const validateActionRequest = validator<ActionRequest>(api("ActionRequest"));
export const validateActionResponse = validator<ActionResponse>(api("ActionResponse"));
export const validateActionResult = validator<ActionResult>(api("ActionResult"));
export const validateActionResultAccepted = validator<ActionResultAccepted>(api("ActionResultAccepted"));
export const validateEventsAccepted = validator<EventsAccepted>(api("EventsAccepted"));
export const validateAction = validator<Action>(api("Action"));
export const validateHire = validator<Hire>(api("Hire"));
export const validateHireToken = validator<HireToken>(api("HireToken"));
export const validateHireList = validator<HireList>(api("HireList"));
/** Shape only. checkViewQueryAnswer also checks it against the Manifest's view. */
export const validateViewQueryAnswer = validator<ViewQueryAnswer>(api("ViewQueryAnswer"));
export const validateViewActionAnswer = andThen(validator<ViewActionAnswer>(api("ViewActionAnswer")), (answer) =>
  buttonErrors(answer.events ?? [], (i) => `/events/${i}`),
);
export const validateFileUploaded = validator<FileUploaded>(api("FileUploaded"));
export const validateMe = validator<Me>(api("Me"));
export const validateErrorBody = validator<ErrorBody>(api("ErrorBody"));
export const validateJwks = validator<Jwks>(api("Jwks"));
/** §9: POST <gateway>/v1/call, for the gateway checking what a bot sends. */
export const validateGatewayCallRequest = validator<GatewayCallRequest>(api("GatewayCallRequest"));
/** §9: exactly as v1 defines it, for the gateway checking what it sends. A bot uses parseGatewayCallAnswer. */
export const validateGatewayCallAnswer = validator<GatewayCallAnswer>(api("GatewayCallAnswer"));

// ---------- a view.query answer against the Manifest ----------

const CELL_BY_COLUMN: Record<ColumnType, (value: unknown) => Result<unknown>> = {
  text: validator(api("TextCell")),
  number: validator(api("NumberCell")),
  datetime: validator(api("DatetimeCell")),
  score: validator(api("ScoreCell")),
  badge: validator(api("BadgeCell")),
  link: validator(api("LinkCell")),
  person: validator(api("PersonCell")),
};

/**
 * §5.2: a bot's answer to view.query for view `viewId`, against the
 * Manifest: its shape, then that every cell is a column of the view and has
 * that column's shape, and that every kpi is one of the view's.
 */
export function checkViewQueryAnswer(manifest: Manifest, viewId: string, answer: unknown): Result<ViewQueryAnswer> {
  const view = manifest.ui?.views?.find((v) => v.id === viewId);
  if (!view) return { ok: false, errors: [{ at: "", message: `the Manifest has no view "${viewId}"` }] };
  const columns = new Map(view.columns.map((c) => [c.id, c.type]));
  const kpis = new Set(view.kpis?.map((k) => k.id));
  const shape = validateViewQueryAnswer(answer);
  const errors = collect((report) => {
    // Every cell is checked below against its column, which says more than the shape's "one of".
    if (!shape.ok) for (const e of shape.errors) if (!/^\/rows\/\d+\/cells\/[^/]+(\/|$)/.test(e.at)) report(e.at, e.message);
    // Read defensively: the shape may have failed.
    const body = isRecord(answer) ? answer : {};
    for (const id of Object.keys(isRecord(body.kpis) ? body.kpis : {})) {
      if (!kpis.has(id)) report(`/kpis/${pointerToken(id)}`, `is not a kpi of view "${viewId}"`);
    }
    (Array.isArray(body.rows) ? (body.rows as unknown[]) : []).forEach((row, r) => {
      const cells = isRecord(row) && isRecord(row.cells) ? row.cells : {};
      for (const [id, cell] of Object.entries(cells)) {
        const at = `/rows/${r}/cells/${pointerToken(id)}`;
        const type = columns.get(id);
        if (type === undefined) {
          report(at, `is not a column of view "${viewId}"`);
          continue;
        }
        if (cell === null) continue;
        const result = CELL_BY_COLUMN[type](cell);
        if (!result.ok) for (const e of result.errors) report(`${at}${e.at}`, `${e.message} (a ${type} column)`);
      }
    });
  });
  // No error left means the shape held too: every column's cell type is one of the shape's.
  return errors.length > 0 ? { ok: false, errors } : shape;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------- the Manifest ----------

/** Schema, then the rules a JSON Schema cannot express (references between parts). */
export function validateManifest(value: unknown): Result<Manifest> {
  return andThen(validateManifestShape, crossChecks)(value);
}

/** `candidates` are the questions the condition may name: for a question's show_if, only earlier ones. */
function checkCondition(cond: RuleCondition, at: string, candidates: Question[], all: Question[], report: Report): void {
  const target = candidates.find((q) => q.id === cond.question);
  if (!target) {
    const index = all.findIndex((q) => q.id === cond.question);
    // §3: show_if names an earlier question. Only a show_if has fewer candidates than questions: those before its own.
    if (index === -1) report(`${at}/question`, `unknown question "${cond.question}"`);
    else if (index === candidates.length) report(`${at}/question`, `must name an earlier question, not "${cond.question}" itself`);
    else report(`${at}/question`, `must name an earlier question: "${cond.question}" comes after this one`);
    return;
  }
  cond.in?.forEach((value, j) => {
    if (target.type === "single" || target.type === "multi") {
      if (!target.options.some((o) => o.value === value)) {
        report(`${at}/in/${j}`, `"${String(value)}" is not an option of question "${target.id}"`);
      }
    } else if (typeof value !== ANSWER_TYPE[target.type]) {
      report(`${at}/in/${j}`, `must be a ${ANSWER_TYPE[target.type]}: question "${target.id}" is ${target.type}`);
    }
  });
}

function crossChecks(m: Manifest): ValidationError[] {
  return collect((report) => {
    const questions = m.setup?.questions ?? [];
    const connections = m.connections ?? [];
    const actions = m.actions ?? [];

    unique(questions, "/setup/questions", "id", report);
    unique(connections, "/connections", "id", report);
    unique(actions, "/actions", "id", report);
    unique(m.schedule?.options, "/schedule/options", "id", report);
    unique(m.ui?.stats, "/ui/stats", "id", report);
    unique(m.ui?.views, "/ui/views", "id", report);
    m.ui?.views?.forEach((view, v) => {
      const at = `/ui/views/${v}`;
      unique(view.columns, `${at}/columns`, "id", report);
      unique(view.filters, `${at}/filters`, "id", report);
      unique(view.kpis, `${at}/kpis`, "id", report);
      unique(view.row_actions, `${at}/row_actions`, "id", report);
      view.filters?.forEach((filter, f) => unique(filter.options, `${at}/filters/${f}/options`, "value", report));
    });

    questions.forEach((q, i) => {
      const at = `/setup/questions/${i}`;
      if (q.type === "single" || q.type === "multi") {
        unique(q.options, `${at}/options`, "value", report);
        const values = new Set(q.options.map((o) => o.value));
        if (q.type === "single" && q.default !== undefined && !values.has(q.default)) {
          report(`${at}/default`, `"${q.default}" is not one of the options`);
        }
        if (q.type === "multi") {
          q.default?.forEach((value, j) => {
            if (!values.has(value)) report(`${at}/default/${j}`, `"${value}" is not one of the options`);
          });
        }
      }
      if (q.type === "number") {
        if (q.min !== undefined && q.max !== undefined && q.min > q.max) report(`${at}/max`, `must not be below min (${q.min})`);
        else if (q.default !== undefined && q.min !== undefined && q.default < q.min) report(`${at}/default`, `must be at least min (${q.min})`);
        else if (q.default !== undefined && q.max !== undefined && q.default > q.max) report(`${at}/default`, `must be at most max (${q.max})`);
        // The form starts with the default: validateAnswers would refuse a fraction.
        if (q.integer === true && q.default !== undefined && !Number.isInteger(q.default)) report(`${at}/default`, "must be a whole number: the question is integer");
      }
      if (q.show_if) checkCondition(q.show_if, `${at}/show_if`, questions.slice(0, i), questions, report);
    });

    connections.forEach((c, i) => {
      if (c.show_if) checkCondition(c.show_if, `/connections/${i}/show_if`, questions, questions, report);
    });

    const autonomy = m.setup?.autonomy;
    if (autonomy && autonomy.default > autonomy.max) {
      report("/setup/autonomy/default", `must not be above max (${autonomy.max})`);
    }
    // §3: without setup.autonomy a bot is { max: 1, default: 1 }.
    const maxLevel = autonomy?.max ?? 1;

    m.setup?.rules?.forEach((rule, i) => {
      const at = `/setup/rules/${i}`;
      checkCondition(rule.if, `${at}/if`, questions, questions, report);
      const { autonomy: level, reclass, limit } = rule.then;
      if (level !== undefined && level > maxLevel) {
        report(`${at}/then/autonomy`, `must not be above setup.autonomy.max (${maxLevel}${autonomy ? "" : ", as setup.autonomy is absent"})`);
      }
      if (reclass) {
        const action = actions.find((a) => a.id === reclass.action);
        if (!action) {
          report(`${at}/then/reclass/action`, `unknown action "${reclass.action}"`);
        } else if (classRank(reclass.class) <= classRank(action.class)) {
          // Rules may only make the bot ask more often (§3).
          report(`${at}/then/reclass/class`, `must be a stricter class than the action's own "${action.class}"`);
        } else if (reclass.class === "spend_or_send" && !action.limit) {
          // §3: a spend_or_send action declares a limit; one from a rule is not enough (see actions below).
          report(`${at}/then/reclass/class`, `action "${action.id}" must declare a limit to become spend_or_send`);
        }
      }
      if (limit) {
        const action = actions.find((a) => a.id === limit.action);
        if (!action) {
          report(`${at}/then/limit/action`, `unknown action "${limit.action}"`);
        } else if (limit.max !== undefined && !Number.isInteger(limit.max) && (action.limit?.unit ?? "count") === "count") {
          report(`${at}/then/limit/max`, `must be an integer: action "${action.id}" counts`);
        }
        if (limit.max_from !== undefined) {
          const source = questions.find((q) => q.id === limit.max_from);
          if (!source) report(`${at}/then/limit/max_from`, `unknown question "${limit.max_from}"`);
          // §3: "a question whose answer is a number".
          else if (source.type !== "number") report(`${at}/then/limit/max_from`, `must name a number question: "${source.id}" is ${source.type}`);
        }
      }
    });

    /** The first action declared for each connection and tool. */
    const byTool = new Map<string, string>();
    actions.forEach((action, i) => {
      const at = `/actions/${i}`;
      unique(action.params, `${at}/params`, "name", report);
      action.params?.forEach((param, p) => {
        if (!param.options) return;
        const optionsAt = `${at}/params/${p}/options`;
        if (param.type !== "text" && param.type !== "list") report(optionsAt, `only a text or list param has options, not ${param.type}`);
        unique(param.options, optionsAt, "value", report);
        // An edit to a blank text empties the param: such an option could not be picked.
        param.options.forEach((o, j) => {
          if (o.value.trim() === "") report(`${optionsAt}/${j}/value`, "must not be blank");
        });
      });
      const via = action.via;
      if (via !== "bot") {
        if (!connections.some((c) => c.id === via.connection)) report(`${at}/via/connection`, `unknown connection "${via.connection}"`);
        // §3: a call at the gateway names the tool, and Kolta must know which action it is.
        const key = JSON.stringify([via.connection, via.tool]);
        const first = byTool.get(key);
        if (first === undefined) byTool.set(key, action.id);
        else report(`${at}/via`, `actions "${first}" and "${action.id}" both declare connection "${via.connection}" and tool "${via.tool}": at most one action per {connection, tool} pair`);
      }
      const amountParam = action.limit?.amount_param;
      if (amountParam !== undefined) {
        const param = action.params?.find((p) => p.name === amountParam);
        if (!param || (param.type !== "money" && param.type !== "number")) {
          report(`${at}/limit/amount_param`, "must name a param of this action of type money or number");
        }
      }
    });

    const schedule = m.schedule;
    const options = schedule?.options ?? [];
    if (schedule?.default !== undefined && !options.some((o) => o.id === schedule.default)) {
      report("/schedule/default", `"${schedule.default}" is not one of schedule.options`);
    }
    if (options.length > 1 && schedule?.default === undefined) {
      report("/schedule/default", "is required when there are several options");
    }
    options.forEach((option, i) => {
      let valid = true;
      option.cron.forEach((expr, j) => {
        const problem = cronError(expr);
        if (problem) report(`/schedule/options/${i}/cron/${j}`, problem);
        valid &&= problem === undefined;
      });
      const gap = valid ? minCronGap(option.cron) : undefined;
      if (gap && gap.minutes < MIN_CRON_GAP_MINUTES) {
        report(
          `/schedule/options/${i}/cron`,
          `runs at ${gap.first} and ${gap.second}, ${gap.minutes} minute${gap.minutes === 1 ? "" : "s"} apart: an option may run at most every ${MIN_CRON_GAP_MINUTES} minutes`,
        );
      }
    });
  });
}
