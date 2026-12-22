// Drift between types.ts and the schemas shows up here (schema side) and in
// `pnpm types:check` (the `satisfies` clauses in src/fixtures.ts).
import { describe, expect, it } from "vitest";
import {
  attentionResolveFixtures,
  botApiFixtures,
  botEventFixtures,
  callyManifest,
  checkViewQueryAnswer,
  eventFixtures,
  gatewayFixtures,
  minimalManifest,
  parseActionResponse,
  parseActionResultAccepted,
  parseEvent,
  parseEventsAccepted,
  parseGatewayCallAnswer,
  parseHire,
  parseJwks,
  parseMe,
  remiManifest,
  validateAction,
  validateActionRequest,
  validateActionResponse,
  validateActionResult,
  validateActionResultAccepted,
  validateBotEvent,
  validateErrorBody,
  validateEvent,
  validateEventBatch,
  validateEventsAccepted,
  validateFileUploaded,
  validateGatewayCallAnswer,
  validateGatewayCallRequest,
  validateHire,
  validateHireList,
  validateHireToken,
  validateJwks,
  validateManifest,
  validateMe,
  validateViewActionAnswer,
  validateViewQueryAnswer,
  type Result,
} from "../src/index.js";

const pointersOf = (result: Result<unknown>) => (result.ok ? [] : result.errors.map((e) => e.at));
const row = (cells: Record<string, unknown>) => ({ rows: [{ id: "r1", cells }] });

function expectValid(result: Result<unknown>, value: unknown): void {
  expect(result.ok ? [] : result.errors).toEqual([]);
  expect(result).toEqual({ ok: true, value });
}

describe("every fixture validates against its schema", () => {
  it.each([
    ["cally", callyManifest],
    ["remi", remiManifest],
    ["minimal", minimalManifest],
  ])("manifest %s", (_, manifest) => {
    expectValid(validateManifest(manifest), manifest);
  });

  it.each(Object.entries(eventFixtures))("event %s", (type, event) => {
    expect(event.type).toBe(type);
    expectValid(validateEvent(event), event);
  });

  it.each(Object.entries(botEventFixtures))("bot event %s", (type, event) => {
    expect(event.type).toBe(type);
    expectValid(validateBotEvent(event), event);
  });

  it.each(attentionResolveFixtures.map((e) => [e.resolve?.kind, e] as const))("attention.resolve %s", (_, event) => {
    expectValid(validateBotEvent(event), event);
  });

  const api = botApiFixtures;
  it.each([
    ["eventBatch", validateEventBatch, api.eventBatch],
    ["emptyEventBatch", validateEventBatch, api.emptyEventBatch],
    ["eventsAccepted", validateEventsAccepted, api.eventsAccepted],
    ["actionRequest", validateActionRequest, api.actionRequest],
    ["actionResponseRun", validateActionResponse, api.actionResponseRun],
    ["actionResponseAsk", validateActionResponse, api.actionResponseAsk],
    ["actionResponseDeny", validateActionResponse, api.actionResponseDeny],
    ["actionResponseDenyRecorded", validateActionResponse, api.actionResponseDenyRecorded],
    ["actionResult", validateActionResult, api.actionResult],
    ["actionResultAccepted", validateActionResultAccepted, api.actionResultAccepted],
    ["action", validateAction, api.action],
    ["actionFailed", validateAction, api.actionFailed],
    ["hire", validateHire, api.hire],
    ["hireToken", validateHireToken, api.hireToken],
    ["hireList", validateHireList, api.hireList],
    ["viewQueryAnswer", validateViewQueryAnswer, api.viewQueryAnswer],
    ["viewActionAnswer", validateViewActionAnswer, api.viewActionAnswer],
    ["fileUploaded", validateFileUploaded, api.fileUploaded],
    ["me", validateMe, api.me],
    ["error", validateErrorBody, api.error],
    ["jwks", validateJwks, api.jwks],
  ] as const)("bot api %s", (_, validate, value) => {
    expectValid(validate(value), value);
  });

  it("covers every bot api fixture", () => {
    expect(Object.keys(api)).toHaveLength(21);
  });

  it.each(Object.entries(gatewayFixtures))("gateway %s", (name, value) => {
    expectValid(name === "callRequest" ? validateGatewayCallRequest(value) : validateGatewayCallAnswer(value), value);
  });
});

describe("the schemas reject what the types forbid", () => {
  it("an unknown field on a bot event", () => {
    const result = validateBotEvent({ ...botEventFixtures.progress, colour: "red" });
    expect(result).toEqual({ ok: false, errors: [{ at: "/colour", message: "is not allowed" }] });
  });

  it("an unknown bot event type", () => {
    expect(validateBotEvent({ type: "message.edit" })).toEqual({
      ok: false,
      errors: [{ at: "/type", message: "is not a known value" }],
    });
  });

  it("event data that belongs to another type", () => {
    const result = validateEvent({ ...eventFixtures.ping, data: eventFixtures["hire.sync"].data });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual(["/data/reason"]);
  });

  it("a reason that does not go with the decision", () => {
    const result = validateActionResponse({ ...botApiFixtures.actionResponseRun, reason: "over_limit" });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual(["/reason"]);
  });

  it("a javascript: link on a card", () => {
    const complete = botEventFixtures["message.complete"];
    const card = { ...complete.cards[0], link: { url: "javascript:alert(1)" } };
    const result = validateBotEvent({ ...complete, cards: [card] });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toContain("/cards/0/link/url");
  });

  it("a card with more than 3 metrics", () => {
    const complete = botEventFixtures["message.complete"];
    const metric = { label: "Còn trống", value: "2 giờ" };
    const card = { ...complete.cards[0], metrics: [metric, metric, metric, metric] };
    const result = validateBotEvent({ ...complete, cards: [card] });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual(["/cards/0/metrics"]);
  });

  it.each<[string, number, (i: number) => unknown]>([
    ["fields", 12, (i) => ({ label: `Trường ${i}`, value: "x" })],
    ["tags", 8, (i) => `nhãn ${i}`],
    ["buttons", 4, (i) => ({ id: `b${i}`, label: `Nút ${i}` })],
  ])("a card with more %s than §3 allows", (list, cap, item) => {
    const complete = botEventFixtures["message.complete"];
    const withItems = (n: number) => validateBotEvent({ ...complete, cards: [{ ...complete.cards[0], [list]: Array.from({ length: n }, (_, i) => item(i)) }] });
    expect(withItems(cap).ok).toBe(true);
    expect(withItems(cap + 1)).toEqual({ ok: false, errors: [{ at: `/cards/0/${list}`, message: `must NOT have more than ${cap} items` }] });
  });

  it("a hire without its owner", () => {
    const { owner: _, ...hire } = botApiFixtures.hire;
    expect(validateHire(hire)).toEqual({ ok: false, errors: [{ at: "/owner", message: "is required" }] });
  });

  it("a ping that carries a hire or a token, and any other event that does not", () => {
    expect(pointersOf(validateEvent({ ...eventFixtures.ping, hire: botApiFixtures.hire }))).toEqual(["/hire"]);
    expect(pointersOf(validateEvent({ ...eventFixtures.ping, token: botApiFixtures.hireToken }))).toEqual(["/token"]);
    expect(pointersOf(validateEvent({ ...eventFixtures["hire.sync"], hire: null }))).toEqual(["/hire"]);
    expect(pointersOf(validateEvent({ ...eventFixtures["message.created"], token: null }))).toEqual(["/token"]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a revoked connection status", { connections: { calendar: { connector: "google-calendar", status: "revoked" } } }, "/connections/calendar/status"],
    ["a schedule without an option", { schedule: { option: null, timezone: "Asia/Ho_Chi_Minh" } }, "/schedule/option"],
  ])("a hire with %s", (_, change, at) => {
    const result = validateHire({ ...botApiFixtures.hire, ...change });
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual([at]);
  });

  it("event data limits: view.query limit 1..200, schedule.due option an id or null", () => {
    const query = eventFixtures["view.query"];
    for (const [limit, ok] of [[1, true], [200, true], [201, false], [0, false]] as const) {
      expect(validateEvent({ ...query, data: { ...query.data, limit } }).ok).toBe(ok);
    }
    const due = eventFixtures["schedule.due"];
    expect(validateEvent({ ...due, data: { ...due.data, option: null, manual: true } }).ok).toBe(true);
    const bad = validateEvent({ ...due, data: { ...due.data, option: "Weekday" } });
    expect(bad.ok ? [] : bad.errors.map((e) => e.at)).toEqual(["/data/option"]);
  });

  it("a card.action without value is fine, one with a button id that is not an id is not", () => {
    const { value: _, ...data } = eventFixtures["card.action"].data;
    expect(validateEvent({ ...eventFixtures["card.action"], data }).ok).toBe(true);
    expect(validateEvent({ ...eventFixtures["card.action"], data: { ...data, button_id: "Book Now" } }).ok).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an action_id for an unrecorded deny", { ...botApiFixtures.actionResponseDeny, action_id: "act_1" }, "/action_id"],
    ["no action_id for a recorded deny", { ...botApiFixtures.actionResponseDenyRecorded, action_id: null }, "/action_id"],
    ["no action_id for run", { ...botApiFixtures.actionResponseRun, action_id: null }, "/action_id"],
    ["an expires_at for run", { ...botApiFixtures.actionResponseRun, expires_at: "2026-11-30T14:03:30Z" }, "/expires_at"],
    ["no expires_at for ask", { ...botApiFixtures.actionResponseAsk, expires_at: null }, "/expires_at"],
    ["a reason this version does not list", { ...botApiFixtures.actionResponseAsk, reason: "needs_owner" }, "/reason"],
  ])("an action response with %s", (_, response, at) => {
    const result = validateActionResponse(response);
    expect(result.ok ? [] : result.errors.map((e) => e.at)).toEqual([at]);
  });

  it("params: any JSON value, names of 1 to 64 characters", () => {
    const request = botApiFixtures.actionRequest;
    expect(validateActionRequest({ ...request, params: { "Người nhận": null, nested: { a: [1, { b: true }] } } }).ok).toBe(true);
    expect(validateActionRequest({ ...request, params: { "": 1 } }).ok).toBe(false);
    expect(validateActionRequest({ ...request, params: { ["p".repeat(65)]: 1 } }).ok).toBe(false);
    expect(validateActionRequest({ ...request, params: { "a\nb": 1 } }).ok).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["highlight as text", { ...botEventFixtures.report, highlight: "3 cuộc họp" }],
    ["a finish_reason v1 does not list", { ...botEventFixtures["message.complete"], finish_reason: "tool_calls" }],
    ["a file given as an object", { ...botEventFixtures.report, files: [{ id: "file_1" }] }],
    ["an error code in camelCase", { ...botEventFixtures.error, code: "calendarDown" }],
    ["an error code of 65 characters", { ...botEventFixtures.error, code: `e${"r".repeat(64)}` }],
    ["a stats value that is a boolean", { type: "stats", items: [{ id: "booked", value: true }] }],
    ["an empty suggestion", { ...botEventFixtures["message.complete"], suggestions: [""] }],
  ])("a bot event with %s", (_, event) => {
    expect(validateBotEvent(event).ok).toBe(false);
  });

  it("a stats value that is text, and every finish_reason v1 lists", () => {
    expect(validateBotEvent({ type: "stats", items: [{ id: "hours_saved", value: "4 giờ" }] }).ok).toBe(true);
    for (const finish_reason of ["stop", "length", "cancelled", "error"]) {
      expect(validateBotEvent({ ...botEventFixtures["message.complete"], finish_reason }).ok).toBe(true);
    }
  });

  it("two buttons of one card with the same id, wherever bot events are checked", () => {
    const complete = botEventFixtures["message.complete"];
    const card = complete.cards[0];
    const twice = { ...complete, cards: [{ ...card, buttons: [{ id: "book", label: "A" }, { id: "book", label: "B" }] }] };
    const error = { at: "/cards/0/buttons/1/id", message: 'duplicate id "book" (first at /cards/0/buttons/0/id)' };
    expect(validateBotEvent(twice)).toEqual({ ok: false, errors: [error] });
    expect(validateEventBatch({ events: [botEventFixtures.progress, twice] })).toEqual({
      ok: false,
      errors: [{ at: "/events/1/cards/0/buttons/1/id", message: 'duplicate id "book" (first at /events/1/cards/0/buttons/0/id)' }],
    });
    expect(validateViewActionAnswer({ events: [twice] }).ok).toBe(false);
    // The same id on two different cards is fine.
    expect(validateBotEvent({ ...complete, cards: [card, { ...card, id: "slot_2" }] }).ok).toBe(true);
  });

  it("a card button whose id is not an id, or whose style v1 does not have", () => {
    const complete = botEventFixtures["message.complete"];
    const card = complete.cards[0];
    expect(validateBotEvent({ ...complete, cards: [{ ...card, buttons: [{ id: "Book", label: "A" }] }] }).ok).toBe(false);
    expect(validateBotEvent({ ...complete, cards: [{ ...card, buttons: [{ id: "book", label: "A", style: "warning" }] }] }).ok).toBe(false);
  });

  it("me with versions as plain strings, or a state §6 does not list", () => {
    expect(validateMe({ ...botApiFixtures.me, versions: ["1.2.0"] }).ok).toBe(false);
    expect(pointersOf(validateMe({ ...botApiFixtures.me, versions: [{ version: "1.2.0", state: "rejected" }] }))).toEqual(["/versions/0/state"]);
  });

  it("a hire connection: connector is null exactly while missing (§5)", () => {
    const hire = botApiFixtures.hire;
    const withContacts = (contacts: unknown) => validateHire({ ...hire, connections: { ...hire.connections, contacts } });
    expect(withContacts({ connector: null, status: "missing" }).ok).toBe(true);
    for (const status of ["connected", "expired"]) {
      expect(pointersOf(withContacts({ connector: null, status }))).toEqual(["/connections/contacts/connector"]);
    }
    expect(pointersOf(withContacts({ connector: "google-contacts", status: "missing" }))).toEqual(["/connections/contacts/connector"]);
    expect(pointersOf(withContacts({ connector: "Google Contacts", status: "connected" }))).toEqual(["/connections/contacts/connector"]);
  });

  it("an attention code of Kolta's own (kolta_), with a message that says why", () => {
    const expected = [{ at: "/code", message: "must be a code that does not start with kolta_: those codes belong to Kolta" }];
    expect(validateBotEvent({ ...botEventFixtures.attention, code: "kolta_connection_required" })).toEqual({ ok: false, errors: expected });
    expect(validateBotEvent({ type: "attention.clear", code: "kolta_delivery_failing" })).toEqual({ ok: false, errors: expected });
    expect(validateBotEvent({ type: "attention.clear", code: "my_kolta_key" }).ok).toBe(true);
  });

  it("a card id of 1 to 128 visible characters (§3): no whitespace or control characters", () => {
    const complete = botEventFixtures["message.complete"];
    const withId = (id: string) => validateBotEvent({ ...complete, cards: [{ ...complete.cards[0], id }] });
    for (const id of ["ứng-viên/42", "a".repeat(128), "😀"]) expect(withId(id).ok, id).toBe(true);
    for (const id of ["", " a b", "a\u0000", "a\tb", "a".repeat(129)]) expect(pointersOf(withId(id)), JSON.stringify(id)).toEqual(["/cards/0/id"]);
    const action = eventFixtures["card.action"];
    expect(validateEvent({ ...action, data: { ...action.data, card_id: "slot 1" } }).ok).toBe(false);
  });
});

describe("checkViewQueryAnswer: a view.query answer against the Manifest's view", () => {
  const remiAnswer = {
    kpis: { new_today: 5, replied: "2/8" },
    rows: [
      {
        id: "cand_an",
        cells: {
          name: { name: "Nguyễn Minh An", subtitle: "Hà Nội", avatar: { text: "MA", color: "#8B5CF6" } },
          headline: "Senior Backend Engineer, Tiki",
          years: 6,
          found_at: "2026-11-30T01:02:00Z",
          stage: { text: "Đã sàng lọc", tone: "good" },
          fit: 87,
          profile: { url: "https://www.linkedin.com/in/nguyen-minh-an", label: "LinkedIn" },
        },
      },
      { id: "cand_binh", cells: { name: { name: "Trần Bình" }, years: null, fit: 0 } },
    ],
  };

  it("accepts Cally's fixture and an answer with every column type, a null cell and no next_cursor", () => {
    expect(checkViewQueryAnswer(callyManifest, "events", botApiFixtures.viewQueryAnswer)).toEqual({
      ok: true,
      value: botApiFixtures.viewQueryAnswer,
    });
    expect(checkViewQueryAnswer(remiManifest, "candidates", remiAnswer)).toEqual({ ok: true, value: remiAnswer });
  });

  it.each<[string, unknown, { at: string; message: string }]>([
    ["a column the view does not have", row({ salary: 62 }), { at: "/rows/0/cells/salary", message: 'is not a column of view "candidates"' }],
    ["a row without id", { rows: [{ cells: { years: 6 } }] }, { at: "/rows/0/id", message: "is required" }],
    ["a kpi the view does not have", { kpis: { hired: 1 }, rows: [] }, { at: "/kpis/hired", message: 'is not a kpi of view "candidates"' }],
    ["a number in a text column", row({ headline: 6 }), { at: "/rows/0/cells/headline", message: "must be string (a text column)" }],
    ["text in a number column", row({ years: "6" }), { at: "/rows/0/cells/years", message: "must be number (a number column)" }],
    ["a date without a time zone", row({ found_at: "2026-11-30 08:00" }), { at: "/rows/0/cells/found_at", message: 'must match format "date-time" (a datetime column)' }],
    ["a score of 101", row({ fit: 101 }), { at: "/rows/0/cells/fit", message: "must be <= 100 (a score column)" }],
    ["a badge given as text", row({ stage: "Mới" }), { at: "/rows/0/cells/stage", message: "must be object (a badge column)" }],
    ["a badge without tone", row({ stage: { text: "Mới" } }), { at: "/rows/0/cells/stage/tone", message: "is required (a badge column)" }],
    ["a javascript: link", row({ profile: { url: "javascript:alert(1)", label: "x" } }), { at: "/rows/0/cells/profile/url", message: "must be an http or https URL with a host and no user name or password (a link column)" }],
    ["a person without a name", row({ name: { subtitle: "Hà Nội" } }), { at: "/rows/0/cells/name/name", message: "is required (a person column)" }],
  ])("refuses %s", (_, answer, error) => {
    expect(checkViewQueryAnswer(remiManifest, "candidates", answer)).toEqual({ ok: false, errors: [error] });
  });

  it("as_of (§5.2): when the bot last refreshed the data, an RFC 3339 time with its offset", () => {
    expect(checkViewQueryAnswer(remiManifest, "candidates", { rows: [], as_of: "2026-11-30T08:00:00+07:00" }).ok).toBe(true);
    for (const as_of of ["2026-11-30T08:00:00", "2026-11-30", 1795990800]) {
      expect(checkViewQueryAnswer(remiManifest, "candidates", { rows: [], as_of }), String(as_of)).toEqual({
        ok: false,
        errors: [{ at: "/as_of", message: typeof as_of === "number" ? "must be string" : 'must match format "date-time"' }],
      });
    }
  });

  it("refuses a view the Manifest does not have", () => {
    expect(checkViewQueryAnswer(remiManifest, "events", remiAnswer)).toEqual({
      ok: false,
      errors: [{ at: "", message: 'the Manifest has no view "events"' }],
    });
  });

  it("says in one line what a cell may be when it has no shape at all", () => {
    expect(validateViewQueryAnswer(row({ headline: true, fit: { score: 1 } }))).toEqual({
      ok: false,
      errors: [
        { at: "/rows/0/cells/headline", message: "must be null, a string, a number, a badge {text, tone}, a link {url, label} or a person {name, subtitle?, avatar?}" },
        { at: "/rows/0/cells/fit", message: "must be null, a string, a number, a badge {text, tone}, a link {url, label} or a person {name, subtitle?, avatar?}" },
      ],
    });
  });
});

describe("receiving (§10): a bot ignores what v1 adds", () => {
  it("drops unknown fields at any depth, from a copy", () => {
    const sent = structuredClone(eventFixtures["message.created"]);
    const extended = {
      ...sent,
      trace_id: "t-1",
      hire: { ...sent.hire, plan: "pro", owner: { ...sent.hire.owner, avatar: "x" } },
      data: { ...sent.data, message: { ...sent.data.message, reactions: [] } },
    };
    const before = structuredClone(extended);
    expect(validateEvent(extended).ok).toBe(false);
    expect(parseEvent(extended)).toEqual({ ok: true, value: sent });
    expect(extended).toEqual(before);
  });

  it("reports an unknown event type so the bot answers 204", () => {
    expect(parseEvent({ ...eventFixtures.ping, type: "hire.deleted" })).toEqual({
      ok: false,
      unknownType: true,
      errors: [{ at: "/type", message: 'unknown event type "hire.deleted"' }],
    });
  });

  it("still refuses a known event that breaks v1", () => {
    const { token: _, ...event } = eventFixtures.ping;
    expect(parseEvent(event)).toEqual({ ok: false, unknownType: false, errors: [{ at: "/token", message: "is required" }] });
    expect(parseEvent(null)).toMatchObject({ ok: false, unknownType: false });
  });

  it("accepts a hire.sync reason v1 may add, which the strict validator refuses", () => {
    const event = { ...eventFixtures["hire.sync"], data: { reason: "plan_changed" } };
    expect(validateEvent(event).ok).toBe(false);
    expect(parseEvent(event)).toEqual({ ok: true, value: event });
  });

  it("accepts a decision reason v1 may add, for each decision, which the strict validator refuses", () => {
    for (const [base, reason] of [
      [botApiFixtures.actionResponseRun, "allowed_by_owner_rule"],
      [botApiFixtures.actionResponseAsk, "needs_review"],
      [botApiFixtures.actionResponseDenyRecorded, "bot_suspended"],
      [botApiFixtures.actionResponseDeny, "quota_exceeded"],
    ] as const) {
      const response = { ...base, reason };
      expect(validateActionResponse(response).ok).toBe(false);
      expect(parseActionResponse(response)).toEqual({ ok: true, value: response });
    }
  });

  it("still refuses a value of a list §10 does not call additive", () => {
    const hire = { ...botApiFixtures.hire, status: "archived" };
    expect(parseHire(hire).ok).toBe(false);
    expect(parseActionResponse({ ...botApiFixtures.actionResponseRun, decision: "maybe" }).ok).toBe(false);
  });

  it("accepts a version state v1 may add (§10 lists version states), which the strict validator refuses", () => {
    const me = { ...botApiFixtures.me, versions: [{ version: "1.0.0", state: "archived" }] };
    expect(validateMe(me).ok).toBe(false);
    expect(parseMe(me)).toEqual({ ok: true, value: me });
  });

  it("reads the small Bot API answers", () => {
    expect(parseEventsAccepted({ accepted: 3, duplicates: 1 })).toEqual({ ok: true, value: { accepted: 3 } });
    expect(parseActionResultAccepted({ ok: true })).toEqual({ ok: true, value: { ok: true } });
    expect(parseActionResultAccepted({ ok: false }).ok).toBe(false);
  });

  it("reads Bot API answers and a JWKS with fields v1 does not know", () => {
    const jwks = { keys: [{ ...botApiFixtures.jwks.keys[0], use: "sig" }] };
    expect(validateJwks(jwks).ok).toBe(false);
    expect(parseJwks(jwks)).toEqual({ ok: true, value: botApiFixtures.jwks });
    expect(parseHire({ ...botApiFixtures.hire, plan: "pro" })).toEqual({ ok: true, value: botApiFixtures.hire });
    expect(parseActionResponse({ ...botApiFixtures.actionResponseAsk, card_url: "https://x.test/" })).toEqual({
      ok: true,
      value: botApiFixtures.actionResponseAsk,
    });
  });
});

const event = (action: unknown) => ({ ...eventFixtures["action.resolved"], data: { action } });

describe("action.resolved failed (§7.3): result is { error, outcome, detail?, result? }", () => {
  const failed = botApiFixtures.actionFailed;

  it("is read as Kolta sends it, by both the strict validator and the reader", () => {
    expect(validateEvent(event(failed))).toEqual({ ok: true, value: event(failed) });
    expect(parseEvent(event(failed))).toEqual({ ok: true, value: event(failed) });
    for (const outcome of ["not_sent", "sent", "unknown"]) {
      const { detail: _, ...result } = { ...failed.result, outcome };
      expect(parseEvent(event({ ...failed, result })).ok, outcome).toBe(true);
    }
  });

  it("keeps the tool's own explanation when the tool itself reported the error, wherever it is read", () => {
    // Kolta forwards a tool_error's MCP result whole, as the gateway's 502 brings it (§9).
    const result = { error: "tool_error", outcome: "sent", result: { content: [{ type: "text", text: "Slot already booked." }], isError: true } };
    expect(validateEvent(event({ ...failed, result }))).toEqual({ ok: true, value: event({ ...failed, result }) });
    expect(validateAction({ ...failed, result })).toEqual({ ok: true, value: { ...failed, result } });
    expect(parseEvent(event({ ...failed, result }))).toEqual({ ok: true, value: event({ ...failed, result }) });
  });

  it("refuses a failed result without an outcome, or with one v1 does not list, wherever it is read", () => {
    const { outcome: _, ...noOutcome } = failed.result;
    for (const [result, at] of [
      [noOutcome, "/data/action/result/outcome"],
      [{ error: "outcome unknown" }, "/data/action/result/outcome"],
      [{ ...failed.result, outcome: "maybe" }, "/data/action/result/outcome"],
      [{ outcome: "unknown" }, "/data/action/result/error"],
      ["outcome unknown", "/data/action/result"],
    ] as const) {
      expect(pointersOf(validateEvent(event({ ...failed, result }))), JSON.stringify(result)).toEqual([at]);
      expect(parseEvent(event({ ...failed, result })).ok, JSON.stringify(result)).toBe(false);
    }
    expect(pointersOf(validateAction({ ...failed, result: noOutcome }))).toEqual(["/result/outcome"]);
  });

  it("drops a field v1 does not know from a failed result when reading; the strict validator refuses it", () => {
    const result = { ...failed.result, retry_after_s: 30 };
    expect(pointersOf(validateEvent(event({ ...failed, result })))).toEqual(["/data/action/result/retry_after_s"]);
    expect(parseEvent(event({ ...failed, result }))).toEqual({ ok: true, value: event(failed) });
  });

  it("leaves a done result as any JSON, and a failed one without a result alone", () => {
    expect(validateAction({ ...failed, status: "done", result: { content: [], structuredContent: { id: "ev_1" } } }).ok).toBe(true);
    expect(validateAction({ ...failed, status: "done", result: "ok" }).ok).toBe(true);
    // Kolta fills the result only for an action it ran (a connection action): a via-bot action has none.
    expect(validateAction({ ...failed, result: null }).ok).toBe(true);
  });
});

describe("the MCP Gateway's answer (§9), read by a bot", () => {
  it("each status, dropping what v1 does not know", () => {
    const { callRequest: _, ...answers } = gatewayFixtures;
    for (const answer of Object.values(answers)) {
      expect(parseGatewayCallAnswer({ ...answer, trace_id: "t-1" })).toEqual({ ok: true, value: answer });
    }
  });

  it("a 502 as the gateway sends it: detail on an upstream error, the tool's result on tool_error, both kept", () => {
    for (const answer of [gatewayFixtures.failedUpstream, gatewayFixtures.failedToolError]) {
      expect(validateGatewayCallAnswer(answer)).toEqual({ ok: true, value: answer });
    }
    expect(parseGatewayCallAnswer(gatewayFixtures.failedToolError)).toMatchObject({ ok: true, value: { result: { isError: true } } });
    expect(parseGatewayCallAnswer(gatewayFixtures.failedUpstream)).toMatchObject({ ok: true, value: { detail: "tools/call answered HTTP 500" } });
    expect(validateGatewayCallAnswer({ ...gatewayFixtures.failedUpstream, detail: 500 }).ok).toBe(false);
  });

  it("a deny reason v1 may add, which the strict validator refuses", () => {
    const denied = { status: "denied", reason: "tool_disabled" };
    expect(validateGatewayCallAnswer(denied).ok).toBe(false);
    expect(parseGatewayCallAnswer(denied)).toEqual({ ok: true, value: denied });
  });

  it("refuses a 502 without its outcome, an outcome v1 does not list, and a status v1 does not have", () => {
    const { outcome: _, ...noOutcome } = gatewayFixtures.failed;
    expect(parseGatewayCallAnswer(noOutcome)).toEqual({ ok: false, errors: [{ at: "/outcome", message: "is required" }] });
    expect(parseGatewayCallAnswer({ ...gatewayFixtures.failed, outcome: "maybe" }).ok).toBe(false);
    expect(parseGatewayCallAnswer({ status: "queued" })).toEqual({ ok: false, errors: [{ at: "/status", message: "is not a known value" }] });
  });

  it("the call: note is optional, an unknown field is refused", () => {
    const { note: _, ...call } = gatewayFixtures.callRequest;
    expect(validateGatewayCallRequest(call).ok).toBe(true);
    expect(validateGatewayCallRequest({ ...call, timeout_ms: 10 })).toEqual({ ok: false, errors: [{ at: "/timeout_ms", message: "is not allowed" }] });
  });

  it("the call: the gateway's limits on the key (1 to 128, no control character) and the note (2,000, line breaks and tabs)", () => {
    const call = gatewayFixtures.callRequest;
    expect(validateGatewayCallRequest({ ...call, idempotency_key: "k".repeat(128), note: `${"n".repeat(1998)}\r\n` }).ok).toBe(true);
    expect(validateGatewayCallRequest({ ...call, note: "Hai dòng:\n\tthụt vào." }).ok).toBe(true);
    // Characters, not UTF-16 units: the gateway counts runes.
    expect(validateGatewayCallRequest({ ...call, idempotency_key: "😀".repeat(128), note: "😀".repeat(2000) }).ok).toBe(true);
    const refused = (patch: Partial<typeof call>) => {
      const result = validateGatewayCallRequest({ ...call, ...patch });
      return result.ok ? [] : result.errors.map((e) => e.at);
    };
    expect(refused({ idempotency_key: "k".repeat(129) })).toEqual(["/idempotency_key"]);
    expect(refused({ idempotency_key: "" })).toEqual(["/idempotency_key"]);
    expect(refused({ idempotency_key: "a\tb" })).toEqual(["/idempotency_key"]);
    expect(refused({ note: "n".repeat(2001) })).toEqual(["/note"]);
    expect(refused({ note: "chuông\u0007" })).toEqual(["/note"]);
    expect(refused({ note: "\u0085" })).toEqual(["/note"]);
    expect(validateGatewayCallRequest({ ...call, note: "a\u0000" })).toEqual({ ok: false, errors: [{ at: "/note", message: "must be text without control characters other than line breaks and tabs" }] });
  });
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("fixtures/*.json are src/fixtures.ts", () => {
  // `vitest run -u` rewrites them after a change to src/fixtures.ts.
  it("manifests", async () => {
    await expect(json(callyManifest)).toMatchFileSnapshot("../fixtures/manifest.cally.json");
    await expect(json(remiManifest)).toMatchFileSnapshot("../fixtures/manifest.remi.json");
    await expect(json(minimalManifest)).toMatchFileSnapshot("../fixtures/manifest.minimal.json");
  });

  it("events, bot events and bot api bodies", async () => {
    await expect(json(eventFixtures)).toMatchFileSnapshot("../fixtures/events.json");
    await expect(json({ ...botEventFixtures, attention_resolve: attentionResolveFixtures })).toMatchFileSnapshot(
      "../fixtures/bot-events.json",
    );
    await expect(json(botApiFixtures)).toMatchFileSnapshot("../fixtures/bot-api.json");
    await expect(json(gatewayFixtures)).toMatchFileSnapshot("../fixtures/gateway.json");
  });
});
