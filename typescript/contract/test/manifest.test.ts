import { describe, expect, it } from "vitest";
import {
  botEventFixtures,
  callyManifest,
  eventFixtures,
  minimalManifest,
  remiManifest,
  validateBotEvent,
  validateEvent,
  validateManifest,
} from "../src/index.js";

const DELETE = Symbol("delete");
type Edit = [pointer: string, value: unknown];

/** A deep copy of `base` with each JSON Pointer set to its value ("-" appends, DELETE removes). */
function edited(base: unknown, ...edits: Edit[]): unknown {
  const copy = structuredClone(base);
  for (const [pointer, value] of edits) {
    const keys = pointer.split("/").slice(1);
    const last = keys.pop() ?? "";
    let node = copy as Record<string, unknown>;
    for (const key of keys) node = node[key] as Record<string, unknown>;
    if (value === DELETE) {
      if (Array.isArray(node)) node.splice(Number(last), 1);
      else delete node[last];
    } else if (last === "-" && Array.isArray(node)) {
      node.push(value);
    } else {
      node[last] = value;
    }
  }
  return copy;
}

function pointers(value: unknown): string[] {
  const result = validateManifest(value);
  return result.ok ? [] : result.errors.map((e) => e.at);
}

function errors(value: unknown): Array<{ at: string; message: string }> {
  const result = validateManifest(value);
  return result.ok ? [] : result.errors;
}

const many = (n: number, item: (i: number) => unknown) => Array.from({ length: n }, (_, i) => item(i));
const option = (i: number) => ({ value: `v${i}`, label: `V${i}` });

// callyManifest. Questions: 0 calendar, 1 work_hours, 2 buffer_min, 3 focus_days, 4 invite_external,
// 5 daily_cap, 6 invite_note, 7 careful. Rules: 0 reclass send_invite, 1 limit from daily_cap (no in),
// 2 careful, 3 outlook limit. Actions: 0 find_slots, 1 draft_agenda, 2 create_event, 3 cancel_event,
// 4 send_invite, 5 book_room, 6 clear_day, 7 share_calendar. Schedule: on_demand.
// remiManifest. Schedule options: 0 weekday_morning (one cron), 1 twice_daily (two crons).

/** A question appended to Cally's (index 8) whose show_if names `question`. */
const showIf = (question: string, values: unknown[]): Edit => [
  "/setup/questions/-",
  { id: "extra", type: "text", label: "Extra", show_if: { question, in: values } },
];

describe("schema rejects", () => {
  const cases: Array<[name: string, base: unknown, edits: Edit[], at: string]> = [
    ["missing protocol", callyManifest, [["/protocol", DELETE]], "/protocol"],
    ["another protocol", callyManifest, [["/protocol", "kolta.bot/v2"]], "/protocol"],
    ["missing listing", callyManifest, [["/listing", DELETE]], "/listing"],
    ["an unknown top-level section", callyManifest, [["/pricing", {}]], "/pricing"],
    ["an uppercase bot id", callyManifest, [["/bot/id", "Cally"]], "/bot/id"],
    ["a one-letter bot id", callyManifest, [["/bot/id", "c"]], "/bot/id"],
    ["a bot id of 33 characters", callyManifest, [["/bot/id", `c${"a".repeat(32)}`]], "/bot/id"],
    ["a two-part version", callyManifest, [["/bot/version", "1.2"]], "/bot/version"],
    ["a version with a leading zero", callyManifest, [["/bot/version", "01.2.0"]], "/bot/version"],
    ["a version with a suffix", callyManifest, [["/bot/version", "1.2.0-beta"]], "/bot/version"],
    ["a listing without tagline", callyManifest, [["/listing/tagline", DELETE]], "/listing/tagline"],
    ["a Text object without vi", callyManifest, [["/listing/role", { en: "Calendar assistant" }]], "/listing/role/vi"],
    ["a Text object with another language", callyManifest, [["/listing/role", { vi: "Trợ lý", fr: "Assistant" }]], "/listing/role/fr"],
    ["an empty Text", callyManifest, [["/listing/name", ""]], "/listing/name"],
    ["a Text that is a number", callyManifest, [["/listing/name", 7]], "/listing/name"],
    ["a colour name", callyManifest, [["/listing/avatar/color", "blue"]], "/listing/avatar/color"],
    ["a category with capitals", callyManifest, [["/listing/category", "Productivity"]], "/listing/category"],
    ["a question id with a hyphen", callyManifest, [["/setup/questions/1/id", "work-hours"]], "/setup/questions/1/id"],
    ["a question id of 49 characters", callyManifest, [["/setup/questions/1/id", `w${"a".repeat(48)}`]], "/setup/questions/1/id"],
    ["a connector id with an underscore", callyManifest, [["/connections/0/connectors/0", "google_calendar"]], "/connections/0/connectors/0"],
    ["an unknown question type", callyManifest, [["/setup/questions/0/type", "date"]], "/setup/questions/0/type"],
    ["a single question without options", callyManifest, [["/setup/questions/0/options", DELETE]], "/setup/questions/0/options"],
    ["a text question with options", callyManifest, [["/setup/questions/6/options", [{ value: "a", label: "A" }]]], "/setup/questions/6/options"],
    ["a toggle default that is a string", callyManifest, [["/setup/questions/7/default", "yes"]], "/setup/questions/7/default"],
    ["a number default that is a string", callyManifest, [["/setup/questions/2/default", "10"]], "/setup/questions/2/default"],
    ["min on a single question", callyManifest, [["/setup/questions/1/min", 1]], "/setup/questions/1/min"],
    ["max on a text question", callyManifest, [["/setup/questions/6/max", 10]], "/setup/questions/6/max"],
    ["a min that is not a number", callyManifest, [["/setup/questions/2/min", "0"]], "/setup/questions/2/min"],
    ["integer on a single question", callyManifest, [["/setup/questions/1/integer", true]], "/setup/questions/1/integer"],
    ["integer on a text question", callyManifest, [["/setup/questions/6/integer", false]], "/setup/questions/6/integer"],
    ["integer that is not a boolean", callyManifest, [["/setup/questions/2/integer", "yes"]], "/setup/questions/2/integer"],
    ["sortable that is not a boolean", callyManifest, [["/ui/views/0/columns/1/sortable", "yes"]], "/ui/views/0/columns/1/sortable"],
    ["show_if with an empty list", callyManifest, [["/setup/questions/5/show_if/in", []]], "/setup/questions/5/show_if/in"],
    ["show_if without in (only a rule's if may leave it out)", callyManifest, [["/setup/questions/5/show_if/in", DELETE]], "/setup/questions/5/show_if/in"],
    ["a rule if with an empty in", callyManifest, [["/setup/rules/0/if/in", []]], "/setup/rules/0/if/in"],
    ["autonomy max 6", callyManifest, [["/setup/autonomy/max", 6]], "/setup/autonomy/max"],
    ["autonomy default 0", callyManifest, [["/setup/autonomy/default", 0]], "/setup/autonomy/default"],
    ["autonomy without default", callyManifest, [["/setup/autonomy/default", DELETE]], "/setup/autonomy/default"],
    ["a rule with an empty then", callyManifest, [["/setup/rules/0/then", {}]], "/setup/rules/0/then"],
    ["a rule limit with both max and max_from", callyManifest, [["/setup/rules/1/then/limit/max", 5]], "/setup/rules/1/then/limit"],
    ["a rule limit with neither max nor max_from", callyManifest, [["/setup/rules/1/then/limit/max_from", DELETE]], "/setup/rules/1/then/limit"],
    ["a reclass to an unknown class", callyManifest, [["/setup/rules/0/then/reclass/class", "never"]], "/setup/rules/0/then/reclass/class"],
    ["a connection without connectors", callyManifest, [["/connections/0/connectors", []]], "/connections/0/connectors"],
    ["a connector id with a space", callyManifest, [["/connections/0/connectors/0", "google calendar"]], "/connections/0/connectors/0"],
    ["an unknown action class", callyManifest, [["/actions/0/class", "spend"]], "/actions/0/class"],
    ["an action without via", callyManifest, [["/actions/0/via", DELETE]], "/actions/0/via"],
    ["a via without tool", callyManifest, [["/actions/0/via/tool", DELETE]], "/actions/0/via/tool"],
    ["a via string other than bot", callyManifest, [["/actions/1/via", "gateway"]], "/actions/1/via"],
    ["an unknown param type", callyManifest, [["/actions/0/params/0/type", "date"]], "/actions/0/params/0/type"],
    ["an empty param name", callyManifest, [["/actions/0/params/0/name", ""]], "/actions/0/params/0/name"],
    ["a param name of 65 characters", callyManifest, [["/actions/0/params/0/name", "p".repeat(65)]], "/actions/0/params/0/name"],
    ["a param name with a line break", callyManifest, [["/actions/0/params/0/name", "to\nbcc"]], "/actions/0/params/0/name"],
    ["a param name with a C1 control character", callyManifest, [["/actions/0/params/0/name", "to\u0085"]], "/actions/0/params/0/name"],
    ["a param required that is not a boolean", callyManifest, [["/actions/0/params/0/required", "yes"]], "/actions/0/params/0/required"],
    // Action 1's params: 0 title (text), 1 agenda (longtext).
    ["a param with no options", callyManifest, [["/actions/1/params/0/options", []]], "/actions/1/params/0/options"],
    ["a param with 201 options", callyManifest, [["/actions/1/params/0/options", many(201, option)]], "/actions/1/params/0/options"],
    ["a param option without a label", callyManifest, [["/actions/1/params/0/options", [{ value: "a" }]]], "/actions/1/params/0/options/0/label"],
    ["a param option that is a number", callyManifest, [["/actions/1/params/0/options", [{ value: 1, label: "1" }]]], "/actions/1/params/0/options/0/value"],
    ["spend_or_send without a limit", callyManifest, [["/actions/4/limit", DELETE]], "/actions/4/limit"],
    ["a limit per year", callyManifest, [["/actions/2/limit/per", "year"]], "/actions/2/limit/per"],
    ["several limits as a list", callyManifest, [["/actions/2/limit", [{ per: "day", max: 20 }]]], "/actions/2/limit"],
    ["unit amount without amount_param", callyManifest, [["/actions/2/limit/unit", "amount"]], "/actions/2/limit/amount_param"],
    ["amount_param on a count limit", callyManifest, [["/actions/2/limit/amount_param", "title"]], "/actions/2/limit/amount_param"],
    ["a fractional count limit", callyManifest, [["/actions/2/limit/max", 2.5]], "/actions/2/limit/max"],
    ["a negative limit", callyManifest, [["/actions/5/limit/max", -1]], "/actions/5/limit/max"],
    ["expires_in_s 59", callyManifest, [["/actions/2/expires_in_s", 59]], "/actions/2/expires_in_s"],
    ["expires_in_s 2592001", callyManifest, [["/actions/2/expires_in_s", 2592001]], "/actions/2/expires_in_s"],
    ["an unknown trigger", callyManifest, [["/schedule/trigger", "cron"]], "/schedule/trigger"],
    ["options with trigger on_demand", callyManifest, [["/schedule/options", remiManifest.schedule.options]], "/schedule/options"],
    ["options with trigger event", remiManifest, [["/schedule/trigger", "event"]], "/schedule/options"],
    ["a default with trigger on_demand", callyManifest, [["/schedule/default", "daily"]], "/schedule/default"],
    ["trigger schedule without options", remiManifest, [["/schedule/options", DELETE], ["/schedule/default", DELETE]], "/schedule/options"],
    ["trigger schedule with no options", remiManifest, [["/schedule/options", []], ["/schedule/default", DELETE]], "/schedule/options"],
    ["an option without cron", remiManifest, [["/schedule/options/0/cron", []]], "/schedule/options/0/cron"],
    ["an unknown column type", callyManifest, [["/ui/views/0/columns/0/type", "date"]], "/ui/views/0/columns/0/type"],
    ["a view without columns", callyManifest, [["/ui/views/1/columns", DELETE]], "/ui/views/1/columns"],
    ["a filter type other than select", callyManifest, [["/ui/views/0/filters/0/type", "range"]], "/ui/views/0/filters/0/type"],
    ["an unknown row action style", callyManifest, [["/ui/views/0/row_actions/0/style", "warning"]], "/ui/views/0/row_actions/0/style"],
    ["service.history 101", callyManifest, [["/service/history", 101]], "/service/history"],
    ["service.history -1", callyManifest, [["/service/history", -1]], "/service/history"],
    ["service.turn_timeout_s 9", callyManifest, [["/service/turn_timeout_s", 9]], "/service/turn_timeout_s"],
    ["service.turn_timeout_s 901", callyManifest, [["/service/turn_timeout_s", 901]], "/service/turn_timeout_s"],
  ];

  it.each(cases)("%s", (_, base, edits, at) => {
    expect(pointers(edited(base, ...edits))).toContain(at);
  });
});

describe("cross checks reject", () => {
  // Each case must produce exactly one error, at `at`.
  const cases: Array<[name: string, base: unknown, edits: Edit[], at: string]> = [
    ["a duplicate question id", callyManifest, [["/setup/questions/1/id", "calendar"]], "/setup/questions/1/id"],
    ["a duplicate connection id", callyManifest, [["/connections/1/id", "calendar"]], "/connections/1/id"],
    ["a duplicate action id", callyManifest, [["/actions/1/id", "find_slots"]], "/actions/1/id"],
    ["a duplicate schedule option id", remiManifest, [["/schedule/options/1/id", "weekday_morning"]], "/schedule/options/1/id"],
    ["a duplicate stat id", callyManifest, [["/ui/stats/1/id", "booked"]], "/ui/stats/1/id"],
    ["a duplicate view id", callyManifest, [["/ui/views/1/id", "events"]], "/ui/views/1/id"],
    ["a duplicate column id", callyManifest, [["/ui/views/0/columns/1/id", "title"]], "/ui/views/0/columns/1/id"],
    [
      "a duplicate filter id",
      callyManifest,
      [["/ui/views/0/filters/-", structuredClone(callyManifest.ui.views[0]?.filters?.[0])]],
      "/ui/views/0/filters/1/id",
    ],
    ["a duplicate kpi id", callyManifest, [["/ui/views/0/kpis/1/id", "this_week"]], "/ui/views/0/kpis/1/id"],
    ["a duplicate row action id", callyManifest, [["/ui/views/0/row_actions/1/id", "reschedule"]], "/ui/views/0/row_actions/1/id"],
    ["a duplicate option value", callyManifest, [["/setup/questions/1/options/2/value", "9-18"]], "/setup/questions/1/options/2/value"],
    [
      "a duplicate filter option value",
      callyManifest,
      [["/ui/views/0/filters/0/options/1/value", "upcoming"]],
      "/ui/views/0/filters/0/options/1/value",
    ],
    ["a duplicate param name", callyManifest, [["/actions/2/params/1/name", "title"]], "/actions/2/params/1/name"],
    ["a number question with min above max", callyManifest, [["/setup/questions/5/min", 30]], "/setup/questions/5/max"],
    ["a number default below min", callyManifest, [["/setup/questions/5/default", 0]], "/setup/questions/5/default"],
    ["a number default above max", callyManifest, [["/setup/questions/5/default", 21]], "/setup/questions/5/default"],
    ["a fractional default on an integer question", callyManifest, [["/setup/questions/2/default", 7.5]], "/setup/questions/2/default"],
    [
      "show_if naming a later question",
      callyManifest,
      [["/setup/questions/0/show_if", { question: "invite_external", in: ["auto"] }]],
      "/setup/questions/0/show_if/question",
    ],
    ["show_if naming its own question", callyManifest, [["/setup/questions/5/show_if/question", "daily_cap"]], "/setup/questions/5/show_if/question"],
    ["show_if naming no question", callyManifest, [["/setup/questions/5/show_if/question", "nope"]], "/setup/questions/5/show_if/question"],
    ["show_if with a value that is not an option", callyManifest, [["/setup/questions/5/show_if/in/0", "sometimes"]], "/setup/questions/5/show_if/in/0"],
    ["show_if on a toggle with a string", callyManifest, [showIf("careful", ["true"])], "/setup/questions/8/show_if/in/0"],
    ["show_if on a number with a string", callyManifest, [showIf("buffer_min", ["10"])], "/setup/questions/8/show_if/in/0"],
    ["a connection show_if naming no question", callyManifest, [["/connections/1/show_if/question", "nope"]], "/connections/1/show_if/question"],
    ["a connection show_if with a value that is not an option", callyManifest, [["/connections/1/show_if/in/0", "icloud"]], "/connections/1/show_if/in/0"],
    ["a single default that is not an option", callyManifest, [["/setup/questions/0/default", "icloud"]], "/setup/questions/0/default"],
    ["a multi default that is not an option", callyManifest, [["/setup/questions/3/default", ["sat"]]], "/setup/questions/3/default/0"],
    ["a rule if naming no question", callyManifest, [["/setup/rules/0/if/question", "nope"]], "/setup/rules/0/if/question"],
    ["a rule if without in naming no question", callyManifest, [["/setup/rules/1/if/question", "nope"]], "/setup/rules/1/if/question"],
    ["a rule if with a value that is not an option", callyManifest, [["/setup/rules/0/if/in/0", "maybe"]], "/setup/rules/0/if/in/0"],
    ["a reclass of an unknown action", callyManifest, [["/setup/rules/0/then/reclass/action", "nope"]], "/setup/rules/0/then/reclass/action"],
    ["a reclass to a laxer class", callyManifest, [["/setup/rules/0/then/reclass/class", "minor"]], "/setup/rules/0/then/reclass/class"],
    ["a reclass to the same class", callyManifest, [["/setup/rules/0/then/reclass/class", "spend_or_send"]], "/setup/rules/0/then/reclass/class"],
    ["a limit on an unknown action", callyManifest, [["/setup/rules/1/then/limit/action", "nope"]], "/setup/rules/1/then/limit/action"],
    ["max_from naming no question", callyManifest, [["/setup/rules/1/then/limit/max_from", "nope"]], "/setup/rules/1/then/limit/max_from"],
    ["max_from naming a text question", callyManifest, [["/setup/rules/1/then/limit/max_from", "invite_note"]], "/setup/rules/1/then/limit/max_from"],
    ["max_from naming a toggle question", callyManifest, [["/setup/rules/1/then/limit/max_from", "careful"]], "/setup/rules/1/then/limit/max_from"],
    ["max_from naming a single question", callyManifest, [["/setup/rules/1/then/limit/max_from", "work_hours"]], "/setup/rules/1/then/limit/max_from"],
    [
      // §3: "a question whose answer is a number"; a single answer is a string even when it reads "5".
      "max_from naming a single question with numeric options",
      callyManifest,
      [
        ["/setup/questions/1/options", [{ value: "5", label: "5" }, { value: "10", label: "10" }]],
        ["/setup/questions/1/default", "5"],
        ["/setup/rules/1/then/limit/max_from", "work_hours"],
      ],
      "/setup/rules/1/then/limit/max_from",
    ],
    ["max_from naming a multi question", callyManifest, [["/setup/rules/1/then/limit/max_from", "focus_days"]], "/setup/rules/1/then/limit/max_from"],
    ["autonomy default above max", callyManifest, [["/setup/autonomy/max", 3], ["/setup/autonomy/default", 4]], "/setup/autonomy/default"],
    ["amount_param naming no param", callyManifest, [["/actions/5/limit/amount_param", "price"]], "/actions/5/limit/amount_param"],
    ["amount_param naming a text param", callyManifest, [["/actions/5/limit/amount_param", "room"]], "/actions/5/limit/amount_param"],
    ["via naming an undeclared connection", callyManifest, [["/actions/0/via/connection", "email"]], "/actions/0/via/connection"],
    // §3: at most one action per {connection, tool} pair. cancel_event takes create_event's tool.
    ["two actions with the same connection and tool", callyManifest, [["/actions/3/via/tool", "create_event"]], "/actions/3/via"],
    ["a schedule default that is not an option", remiManifest, [["/schedule/default", "hourly"]], "/schedule/default"],
    ["several schedule options, no default", remiManifest, [["/schedule/default", DELETE]], "/schedule/default"],
    ["several schedule options, not editable, no default", remiManifest, [["/schedule/editable", false], ["/schedule/default", DELETE]], "/schedule/default"],
    ["a cron hour of 25", remiManifest, [["/schedule/options/0/cron/0", "0 25 * * *"]], "/schedule/options/0/cron/0"],
    ["a 6-field cron", remiManifest, [["/schedule/options/1/cron/1", "0 0 17 * * 1-5"]], "/schedule/options/1/cron/1"],
    ["a cron nickname", remiManifest, [["/schedule/options/0/cron/0", "@daily"]], "/schedule/options/0/cron/0"],
    ["a cron that never runs", remiManifest, [["/schedule/options/0/cron/0", "0 9 31 2 *"]], "/schedule/options/0/cron/0"],
    ["a cron with ?", remiManifest, [["/schedule/options/0/cron/0", "0 9 ? * *"]], "/schedule/options/0/cron/0"],
    ["a cron with L", remiManifest, [["/schedule/options/0/cron/0", "0 9 L * *"]], "/schedule/options/0/cron/0"],
    ["a cron with nL", remiManifest, [["/schedule/options/0/cron/0", "0 9 31L * *"]], "/schedule/options/0/cron/0"],
    ["a cron with #", remiManifest, [["/schedule/options/0/cron/0", "0 9 * * 1#1"]], "/schedule/options/0/cron/0"],
    ["a cron with W", remiManifest, [["/schedule/options/0/cron/0", "0 9 15W * *"]], "/schedule/options/0/cron/0"],
    ["an option running every 4 minutes", remiManifest, [["/schedule/options/0/cron/0", "*/4 8-17 * * 1-5"]], "/schedule/options/0/cron"],
    ["an option whose two crons run 3 minutes apart", remiManifest, [["/schedule/options/1/cron/1", "3 8 * * 1-5"]], "/schedule/options/1/cron"],
    [
      "an option whose crons run close only across midnight",
      remiManifest,
      [["/schedule/options/1/cron", ["58 23 * * SUN", "0 0 * * MON"]]],
      "/schedule/options/1/cron",
    ],
    ["a duplicate param option", callyManifest, [["/actions/1/params/0/options", [option(0), option(1), option(0)]]], "/actions/1/params/0/options/2/value"],
    ["a blank param option", callyManifest, [["/actions/1/params/0/options", [{ value: " ", label: "Trống" }]]], "/actions/1/params/0/options/0/value"],
    ["options on a longtext param", callyManifest, [["/actions/1/params/1/options", [option(0)]]], "/actions/1/params/1/options"],
    ["options on a number param", callyManifest, [["/actions/4/params/2/options", [option(0)]]], "/actions/4/params/2/options"],
    ["a rule autonomy above setup.autonomy.max", callyManifest, [["/setup/rules/2/then/autonomy", 5]], "/setup/rules/2/then/autonomy"],
    [
      "a reclass to spend_or_send of an action without a limit",
      callyManifest,
      [["/setup/rules/0/then/reclass", { action: "cancel_event", class: "spend_or_send" }]],
      "/setup/rules/0/then/reclass/class",
    ],
    ["a fractional rule limit on a count limit", callyManifest, [["/setup/rules/3/then/limit/max", 2.5]], "/setup/rules/3/then/limit/max"],
    [
      "a fractional rule limit on an action without a limit",
      callyManifest,
      [["/setup/rules/3/then/limit", { action: "cancel_event", per: "day", max: 1.5 }]],
      "/setup/rules/3/then/limit/max",
    ],
  ];

  it.each(cases)("%s", (_, base, edits, at) => {
    expect(pointers(edited(base, ...edits))).toEqual([at]);
  });

  it("a rule autonomy above 1 when setup.autonomy is absent (§3: { max: 1, default: 1 })", () => {
    // Rule 2's own autonomy 1 is fine without setup.autonomy; 2 is not.
    expect(errors(edited(callyManifest, ["/setup/autonomy", DELETE]))).toEqual([]);
    const manifest = edited(callyManifest, ["/setup/autonomy", DELETE], ["/setup/rules/2/then/autonomy", 2]);
    expect(errors(manifest)).toEqual([
      { at: "/setup/rules/2/then/autonomy", message: "must not be above setup.autonomy.max (1, as setup.autonomy is absent)" },
    ]);
  });

  it("a spend_or_send action whose only limit comes from a rule", () => {
    // Rule 1 sets a daily limit for send_invite whenever daily_cap is answered; still not enough.
    expect(pointers(edited(callyManifest, ["/actions/4/limit", DELETE]))).toEqual(["/actions/4/limit"]);
  });

  it("an action via a connection when the manifest has none", () => {
    const action = { id: "a", title: "A", class: "read", via: { connection: "calendar", tool: "list" } };
    expect(pointers(edited(minimalManifest, ["/actions", [action]]))).toEqual(["/actions/0/via/connection"]);
  });

  it("does not run the cross checks on a manifest the schema rejects", () => {
    const manifest = edited(callyManifest, ["/bot/id", "C"], ["/actions/1/id", "find_slots"]);
    expect(pointers(manifest)).toEqual(["/bot/id"]);
  });

  it("does not check the gap of an option with an invalid cron", () => {
    expect(pointers(edited(remiManifest, ["/schedule/options/1/cron", ["*/1 * * * *", "0 9 ? * *"]]))).toEqual(["/schedule/options/1/cron/1"]);
  });
});

describe("accepts", () => {
  it.each<[string, unknown, Edit[]]>([
    ["Cally as it is", callyManifest, []],
    ["Remi as it is", remiManifest, []],
    ["max_from naming a number question", callyManifest, [["/setup/rules/1/then/limit/max_from", "buffer_min"]]],
    ["a fractional amount limit", callyManifest, [["/actions/5/limit/max", 1999999.5]]],
    ["an event bot without schedule options", callyManifest, [["/schedule", { trigger: "event", editable: false }]]],
    ["a bot without a schedule section", callyManifest, [["/schedule", DELETE]]],
    ["a show_if on a toggle with a boolean", callyManifest, [showIf("careful", [true])]],
    ["a show_if on a number question with a number", callyManifest, [showIf("buffer_min", [0])]],
    ["a question id that is also an Object.prototype name", callyManifest, [["/setup/questions/6/id", "constructor"]]],
    ["a question id of 48 characters", callyManifest, [["/setup/questions/6/id", `w${"a".repeat(47)}`]]],
    ["a number question without min or max", callyManifest, [["/setup/questions/5/min", DELETE], ["/setup/questions/5/max", DELETE]]],
    ["a number question with min equal to max", callyManifest, [["/setup/questions/5/min", 10], ["/setup/questions/5/max", 10]]],
    ["a fractional default on a number question that is not integer", callyManifest, [["/setup/questions/2/integer", false], ["/setup/questions/2/default", 7.5]]],
    ["a column that is not sortable, and one that says so", callyManifest, [["/ui/views/0/columns/0/sortable", false], ["/ui/views/1/columns/1/sortable", true]]],
    ["a limit of 0 (always over the limit)", callyManifest, [["/actions/2/limit/max", 0]]],
    ["a rule autonomy equal to setup.autonomy.max", callyManifest, [["/setup/rules/2/then/autonomy", 4]]],
    ["a rule if without in on a single question", callyManifest, [["/setup/rules/0/if", { question: "invite_external" }]]],
    ["a reclass to spend_or_send of an action with a limit", callyManifest, [["/setup/rules/0/then/reclass", { action: "create_event", class: "spend_or_send" }]]],
    ["a fractional rule limit on an amount limit", callyManifest, [["/setup/rules/3/then/limit", { action: "book_room", per: "day", max: 2.5 }]]],
    ["a param name with spaces, dots and Vietnamese", callyManifest, [["/actions/0/params/0/name", "Người tham dự.email"]]],
    ["a param name of 64 characters", callyManifest, [["/actions/0/params/0/name", "p".repeat(64)]]],
    // amount_param names a param, so it has the param name grammar, not the id grammar.
    ["a camelCase amount_param", callyManifest, [["/actions/5/params/2/name", "amountCents"], ["/actions/5/limit/amount_param", "amountCents"]]],
    ["options on a text param, with labels in two languages", callyManifest, [["/actions/1/params/0/options", [{ value: "HN", label: { vi: "Hà Nội", en: "Hanoi" } }]]]],
    ["200 options on a list param", callyManifest, [["/actions/0/params/0/options", many(200, option)]]],
    ["a button style default on a row action", callyManifest, [["/ui/views/0/row_actions/0/style", "default"]]],
    ["several schedule options, not editable, with a default", remiManifest, [["/schedule/editable", false]]],
    ["one schedule option, no default", remiManifest, [["/schedule/default", DELETE], ["/schedule/options", [remiManifest.schedule.options[0]]]]],
    ["an option running exactly every 5 minutes", remiManifest, [["/schedule/options/0/cron/0", "*/5 8-17 * * 1-5"]]],
    ["crons that would be close but never run on the same day", remiManifest, [["/schedule/options/1/cron", ["0 8 * * MON", "2 8 * * TUE"]]]],
    ["a $schema key for editors", callyManifest, [["/$schema", "https://kolta.bot/schema/v1/manifest.schema.json"]]],
    ["the same tool on two connections", callyManifest, [["/actions/0/via", { connection: "contacts", tool: "create_event" }]]],
  ])("%s", (_, base, edits) => {
    expect(errors(edited(base, ...edits))).toEqual([]);
  });
});

const column = (i: number) => ({ id: `c${i}`, label: `C${i}`, type: "text" });
const kpi = (i: number) => ({ id: `k${i}`, label: `K${i}` });
const filter = (i: number) => ({ id: `f${i}`, label: `F${i}`, type: "select", options: [{ value: "a", label: "A" }] });

describe("§3 Lengths: per language, in characters", () => {
  // [where, cap]: Cally's texts, and Remi's for a schedule option label (Cally has none).
  const caps: Array<[at: string, cap: number, base?: unknown]> = [
    ["/listing/name", 40],
    ["/listing/role", 80],
    ["/listing/tagline", 160],
    ["/listing/description", 4000],
    ["/listing/faq/0/a", 2000],
    ["/setup/questions/1/help", 400],
    // Every other text: titles, labels, skills, steps, options, and the rest.
    ["/listing/skills/0", 200],
    ["/listing/how_it_works/0/title", 200],
    ["/listing/how_it_works/0/body", 200],
    ["/listing/faq/0/q", 200],
    ["/listing/changelog", 200],
    ["/setup/questions/0/label", 200],
    ["/setup/questions/0/options/0/label", 200],
    ["/connections/0/title", 200],
    ["/actions/0/title", 200],
    ["/actions/0/params/0/label", 200],
    ["/actions/1/params/0/options/0/label", 200, edited(callyManifest, ["/actions/1/params/0/options", [option(0)]])],
    ["/schedule/options/0/label", 200, remiManifest],
    ["/ui/suggestions/0", 200],
    ["/ui/stats/0/label", 200],
    ["/ui/views/0/title", 200],
    ["/ui/views/0/kpis/0/label", 200],
    ["/ui/views/0/filters/0/label", 200],
    ["/ui/views/0/filters/0/options/0/label", 200],
    ["/ui/views/0/columns/0/label", 200],
    ["/ui/views/0/row_actions/0/label", 200],
  ];

  it.each(caps)("%s: %i", (at, cap, base = callyManifest) => {
    const message = `must NOT have more than ${cap} characters`;
    // Characters, not UTF-16 units: an emoji is one.
    expect(errors(edited(base, [at, "😀".repeat(cap)]))).toEqual([]);
    expect(errors(edited(base, [at, { vi: "ữ".repeat(cap), en: "e".repeat(cap) }]))).toEqual([]);
    expect(errors(edited(base, [at, "a".repeat(cap + 1)]))).toEqual([{ at, message }]);
    expect(errors(edited(base, [at, { vi: "ữ".repeat(cap + 1), en: "e" }]))).toEqual([{ at: `${at}/vi`, message }]);
    expect(errors(edited(base, [at, { vi: "v", en: "e".repeat(cap + 1) }]))).toEqual([{ at: `${at}/en`, message }]);
  });

  it.each<[string, (i: number) => unknown, number]>([
    ["columns", column, 8],
    ["kpis", kpi, 6],
    ["filters", filter, 4],
  ])("a view has at most so many %s", (list, item, cap) => {
    const at = `/ui/views/1/${list}`;
    expect(errors(edited(callyManifest, [at, many(cap, item)]))).toEqual([]);
    expect(errors(edited(callyManifest, [at, many(cap + 1, item)]))).toEqual([{ at, message: `must NOT have more than ${cap} items` }]);
  });
});

describe("error messages say what to change", () => {
  it.each<[string, unknown, Edit[], { at: string; message: string }]>([
    ["a via string other than bot", callyManifest, [["/actions/1/via", "gateway"]], { at: "/actions/1/via", message: 'must be "bot"' }],
    ["a via that is a number", callyManifest, [["/actions/1/via", 5]], { at: "/actions/1/via", message: "must be object" }],
    [
      "a rule limit with both max and max_from",
      callyManifest,
      [["/setup/rules/1/then/limit/max", 5]],
      { at: "/setup/rules/1/then/limit", message: "must have exactly one of max and max_from" },
    ],
    [
      "a rule limit with neither",
      callyManifest,
      [["/setup/rules/1/then/limit/max_from", DELETE]],
      { at: "/setup/rules/1/then/limit", message: "must have exactly one of max and max_from" },
    ],
    [
      "an unknown limit unit, before any count or amount rule",
      callyManifest,
      [["/actions/5/limit/unit", "money"]],
      { at: "/actions/5/limit/unit", message: 'must be one of "count", "amount"' },
    ],
    [
      "an id pattern, in words",
      callyManifest,
      [["/actions/2/id", "Create-Event"]],
      { at: "/actions/2/id", message: "must be a lowercase letter, then up to 47 lowercase letters, digits or _" },
    ],
    [
      "a param name pattern, in words",
      callyManifest,
      [["/actions/0/params/0/name", "a\tb"]],
      { at: "/actions/0/params/0/name", message: "must be 1 to 64 characters, no control characters" },
    ],
    [
      "a fractional default on an integer question",
      callyManifest,
      [["/setup/questions/5/default", 2.5]],
      { at: "/setup/questions/5/default", message: "must be a whole number: the question is integer" },
    ],
    [
      "options with another trigger",
      callyManifest,
      [["/schedule/options", remiManifest.schedule.options]],
      { at: "/schedule/options", message: "is not allowed" },
    ],
    [
      "two actions with the same connection and tool, naming both",
      callyManifest,
      [["/actions/3/via/tool", "create_event"]],
      {
        at: "/actions/3/via",
        message: 'actions "create_event" and "cancel_event" both declare connection "calendar" and tool "create_event": at most one action per {connection, tool} pair',
      },
    ],
    [
      "show_if naming a later question",
      callyManifest,
      [["/setup/questions/0/show_if", { question: "invite_external", in: ["auto"] }]],
      { at: "/setup/questions/0/show_if/question", message: 'must name an earlier question: "invite_external" comes after this one' },
    ],
    [
      "show_if naming its own question",
      callyManifest,
      [["/setup/questions/5/show_if/question", "daily_cap"]],
      { at: "/setup/questions/5/show_if/question", message: 'must name an earlier question, not "daily_cap" itself' },
    ],
    [
      "max_from naming a single question",
      callyManifest,
      [["/setup/rules/1/then/limit/max_from", "work_hours"]],
      { at: "/setup/rules/1/then/limit/max_from", message: 'must name a number question: "work_hours" is single' },
    ],
    [
      "a cron with ?",
      remiManifest,
      [["/schedule/options/0/cron/0", "0 9 ? * 1"]],
      {
        at: "/schedule/options/0/cron/0",
        message: 'day-of-month field "?" is not valid: use numbers, "*", ranges (a-b), lists (a,b) or steps (/n)',
      },
    ],
    [
      "a cron value out of range",
      remiManifest,
      [["/schedule/options/0/cron/0", "61 9 * * *"]],
      { at: "/schedule/options/0/cron/0", message: 'minute field "61": "61" is outside 0-59 or runs backwards' },
    ],
    [
      "two crons of an option too close, naming the two runs",
      remiManifest,
      [["/schedule/options/1/cron/1", "3 8 * * 1-5"]],
      {
        at: "/schedule/options/1/cron",
        message: "runs at 2026-01-01 08:00 and 2026-01-01 08:03, 3 minutes apart: an option may run at most every 5 minutes",
      },
    ],
    [
      "an option too close only on 29 February that is a Monday",
      remiManifest,
      [["/schedule/options/1/cron", ["0 0 29 2 *", "1 0 * * MON"]]],
      {
        at: "/schedule/options/1/cron",
        message: "runs at 2044-02-29 00:00 and 2044-02-29 00:01, 1 minute apart: an option may run at most every 5 minutes",
      },
    ],
  ])("%s", (_, base, edits, error) => {
    expect(errors(edited(base, ...edits))).toEqual([error]);
  });
});

function withLink(url: string): boolean {
  const complete = botEventFixtures["message.complete"];
  return validateBotEvent({ ...complete, cards: [{ ...complete.cards[0], link: { url } }] }).ok;
}

describe("Url", () => {
  it.each(["https://vi.wikipedia.org/wiki/Hà_Nội", "HTTPS://EXAMPLE.COM/x", "http://localhost:4730/x?y=1#z", "https://[::1]/"])(
    "accepts %s",
    (url) => {
      expect(withLink(url)).toBe(true);
    },
  );

  it.each(["https://", "https://kolta.bot@evil.test/", "https://user:pw@example.com/", "https://:80/", "javascript:alert(1)", "ftp://example.com/", " https://example.com/", "https://example.com/a\u0001"])(
    "rejects %j",
    (url) => {
      expect(withLink(url)).toBe(false);
    },
  );
});

describe("lenient where v1 allows it", () => {
  it("a file mime type with parameters", () => {
    const event = structuredClone(eventFixtures["message.created"]);
    const file = event.data.message.files[0];
    if (file) file.mime = "text/plain; charset=utf-8";
    expect(validateEvent(event).ok).toBe(true);
    if (file) file.mime = "";
    expect(validateEvent(event).ok).toBe(false);
  });

  it("a stats event with no items", () => {
    expect(validateBotEvent({ type: "stats", items: [] }).ok).toBe(true);
  });
});
