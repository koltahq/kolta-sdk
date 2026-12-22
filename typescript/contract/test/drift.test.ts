// Every closed list of values in the schemas, against the TypeScript type that
// mirrors it. `all<T>()` fails the type check when a member of T is missing
// from the list; the test fails when the schema and the list differ, or when a
// schema gains a list this table does not name.
import { describe, expect, it } from "vitest";
import botApiSchema from "../schema/bot-api.schema.json" with { type: "json" };
import botEventsSchema from "../schema/bot-events.schema.json" with { type: "json" };
import eventsSchema from "../schema/events.schema.json" with { type: "json" };
import manifestSchema from "../schema/manifest.schema.json" with { type: "json" };
import {
  ACTION_CLASSES,
  pointerToken,
  type Action,
  type ActionClass,
  type ActionResponse,
  type ActionResult,
  type ActionStatus,
  type AskReason,
  type AttentionEvent,
  type AttentionResolve,
  type BotEventType,
  type ButtonStyle,
  type ColumnType,
  type ConnectionStatus,
  type DenyReason,
  type EventData,
  type EventType,
  type FinishReason,
  type GatewayCallAnswer,
  type GatewayOutcome,
  type HireStatus,
  type HireSyncReason,
  type Locale,
  type Message,
  type ParamType,
  type Period,
  type QuestionType,
  type Schedule,
  type StatsEvent,
  type Tone,
  type UnrecordedReason,
  type VersionState,
} from "../src/index.js";

function all<T extends string>() {
  return <const A extends readonly T[]>(values: A, ..._missing: [T] extends [A[number]] ? [] : [missing: Exclude<T, A[number]>]) =>
    values;
}

type SortDirection = NonNullable<EventData["view.query"]["sort"]>["direction"];
type Trend = NonNullable<StatsEvent["items"][number]["trend"]>;
type RunReason = Extract<ActionResponse, { decision: "run" }>["reason"];

const ENUMS: Record<string, readonly string[]> = {
  "manifest.schema.json#/$defs/ActionClass": all<ActionClass>()(ACTION_CLASSES),
  "manifest.schema.json#/$defs/Period": all<Period>()(["day", "week", "month"]),
  "manifest.schema.json#/$defs/ButtonStyle": all<ButtonStyle>()(["primary", "default", "danger"]),
  "manifest.schema.json#/$defs/Question/properties/type": all<QuestionType>()(["single", "multi", "text", "number", "toggle"]),
  "manifest.schema.json#/$defs/Question/oneOf": all<QuestionType>()(["single", "multi", "text", "number", "toggle"]),
  "manifest.schema.json#/$defs/Param/properties/type": all<ParamType>()([
    "text",
    "longtext",
    "number",
    "money",
    "datetime",
    "list",
    "boolean",
  ]),
  "manifest.schema.json#/$defs/ActionLimit/properties/unit": all<"count" | "amount">()(["count", "amount"]),
  "manifest.schema.json#/$defs/Schedule/properties/trigger": all<Schedule["trigger"]>()(["schedule", "event", "on_demand"]),
  "manifest.schema.json#/$defs/View/properties/columns/items/properties/type": all<ColumnType>()([
    "text",
    "number",
    "datetime",
    "badge",
    "score",
    "link",
    "person",
  ]),
  "bot-api.schema.json#/$defs/Hire/properties/status": all<HireStatus>()(["active", "paused", "ended"]),
  "bot-api.schema.json#/$defs/Hire/properties/connections/additionalProperties/properties/status": all<ConnectionStatus>()([
    "connected",
    "expired",
    "missing",
  ]),
  "bot-api.schema.json#/$defs/Hire/properties/owner/properties/locale": all<Locale>()(["vi", "en"]),
  "bot-api.schema.json#/$defs/ActionResponse/properties/decision": all<ActionResponse["decision"]>()(["run", "ask", "deny"]),
  "bot-api.schema.json#/$defs/ActionResponse/oneOf": all<ActionResponse["decision"]>()(["run", "ask", "deny"]),
  "bot-api.schema.json#/$defs/RunReason": all<RunReason>()(["allowed"]),
  "bot-api.schema.json#/$defs/AskReason": all<AskReason>()([
    "needs_level_2",
    "needs_level_3",
    "needs_level_4",
    "needs_level_5",
    "over_limit",
    "always_ask",
  ]),
  "bot-api.schema.json#/$defs/DenyReason": all<DenyReason>()([
    "hire_paused",
    "hire_ended",
    "unknown_action",
    "invalid_params",
    "connection_missing",
  ]),
  // The deny reasons with a null action_id, and the others: together, DenyReason.
  "bot-api.schema.json#/$defs/ActionResponse/oneOf/2/allOf/0/if/properties/reason": all<UnrecordedReason>()([
    "unknown_action",
    "invalid_params",
  ]),
  "bot-api.schema.json#/$defs/ActionResponse/oneOf/2/allOf/1/if/properties/reason": all<Exclude<DenyReason, UnrecordedReason>>()([
    "hire_paused",
    "hire_ended",
    "connection_missing",
  ]),
  "bot-api.schema.json#/$defs/ActionResult/properties/status": all<ActionResult["status"]>()(["done", "failed"]),
  "bot-api.schema.json#/$defs/Action/properties/status": all<ActionStatus>()([
    "approved",
    "denied",
    "expired",
    "cancelled",
    "done",
    "failed",
  ]),
  "bot-api.schema.json#/$defs/Action/properties/decided_by": all<Action["decided_by"]>()(["owner", "auto", "system"]),
  "bot-api.schema.json#/$defs/VersionState": all<VersionState>()(["draft", "published", "retired"]),
  "bot-api.schema.json#/$defs/GatewayCallAnswer/oneOf": all<GatewayCallAnswer["status"]>()(["done", "failed", "pending_approval", "denied"]),
  "bot-api.schema.json#/$defs/GatewayFailed/properties/outcome": all<GatewayOutcome>()(["not_sent", "sent", "unknown"]),
  "events.schema.json#/properties/type": all<EventType>()([
    "hire.sync",
    "message.created",
    "card.action",
    "action.resolved",
    "schedule.due",
    "view.query",
    "view.action",
    "ping",
  ]),
  "events.schema.json#/oneOf": all<EventType>()([
    "hire.sync",
    "message.created",
    "card.action",
    "action.resolved",
    "schedule.due",
    "view.query",
    "view.action",
    "ping",
  ]),
  "events.schema.json#/$defs/Message/properties/role": all<Message["role"]>()(["owner", "bot"]),
  "events.schema.json#/$defs/Message/properties/channel": all<NonNullable<Message["channel"]>>()(["web", "telegram"]),
  "events.schema.json#/$defs/HireSyncReason": all<HireSyncReason>()([
    "created",
    "config",
    "autonomy",
    "schedule",
    "paused",
    "resumed",
    "ended",
    "connection",
    "version",
    "owner",
    "resync",
  ]),
  "events.schema.json#/$defs/ViewQueryData/properties/sort/properties/direction": all<SortDirection>()(["asc", "desc"]),
  "bot-events.schema.json#/oneOf": all<BotEventType>()([
    "message.delta",
    "message.complete",
    "error",
    "progress",
    "report",
    "stats",
    "attention",
    "attention.clear",
  ]),
  "bot-events.schema.json#/$defs/Tone": all<Tone>()(["info", "good", "warn", "bad"]),
  "bot-events.schema.json#/$defs/FinishReason": all<FinishReason>()(["stop", "length", "cancelled", "error"]),
  "bot-events.schema.json#/$defs/Stats/properties/items/items/properties/trend": all<Trend>()(["up", "down", "flat"]),
  "bot-events.schema.json#/$defs/Attention/properties/severity": all<AttentionEvent["severity"]>()(["warning", "blocking"]),
  "bot-events.schema.json#/$defs/AttentionResolve/oneOf": all<AttentionResolve["kind"]>()(["connection", "setup", "link"]),
};

type Node = { [key: string]: unknown };
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

/** Every `enum`, and the tag values of every oneOf with a discriminator (its branches, local $refs followed). */
function closedLists(file: string, schema: Node): Record<string, unknown[]> {
  const found: Record<string, unknown[]> = {};
  const resolve = (node: Node): Node => {
    const ref = node.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/")) return node;
    let target: unknown = schema;
    for (const key of ref.slice(2).split("/")) target = isNode(target) ? target[key] : undefined;
    return isNode(target) ? target : node;
  };
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) return node.forEach((item, i) => walk(item, `${path}/${i}`));
    if (!isNode(node)) return;
    if (Array.isArray(node.enum)) found[`${file}#${path}`] = node.enum;
    const discriminator = node.discriminator;
    if (isNode(discriminator) && typeof discriminator.propertyName === "string" && Array.isArray(node.oneOf)) {
      const tag = discriminator.propertyName;
      found[`${file}#${path}/oneOf`] = node.oneOf.map((branch) => {
        const properties = isNode(branch) ? resolve(branch).properties : undefined;
        const property = isNode(properties) ? properties[tag] : undefined;
        return isNode(property) ? property.const : undefined;
      });
    }
    for (const [key, value] of Object.entries(node)) walk(value, `${path}/${pointerToken(key)}`);
  };
  walk(schema, "");
  return found;
}

describe("the schemas' closed lists match the TypeScript types", () => {
  const found = {
    ...closedLists("manifest.schema.json", manifestSchema),
    ...closedLists("bot-api.schema.json", botApiSchema),
    ...closedLists("events.schema.json", eventsSchema),
    ...closedLists("bot-events.schema.json", botEventsSchema),
  };

  it("names every list the schemas have", () => {
    expect(Object.keys(found).toSorted()).toEqual(Object.keys(ENUMS).toSorted());
  });

  it.each(Object.entries(ENUMS))("%s", (pointer, values) => {
    expect(found[pointer]?.toSorted()).toEqual(values.toSorted());
  });

  it("ACTION_CLASSES is in the schema's order, lowest to highest", () => {
    expect(ACTION_CLASSES).toEqual(manifestSchema.$defs.ActionClass.enum);
  });
});
