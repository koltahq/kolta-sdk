// Hand-written mirror of schema/*.schema.json. The schemas are the authority;
// test/fixtures.test.ts, test/drift.test.ts (every enum) and the `satisfies`
// clauses in fixtures.ts catch drift.

// ---------- shared ----------

/**
 * In a Manifest, capped per language (§3 Lengths, which validateManifest checks): name 40 characters, role 80,
 * tagline 160, description 4,000, an FAQ answer 2,000, a help text 400, every other text 200.
 */
export type Text = string | { vi: string; en?: string };
export type Locale = "vi" | "en";
export type ActionClass = "read" | "draft" | "minor" | "spend_or_send" | "risky" | "always_ask";
export type Period = "day" | "week" | "month";
export type Level = 1 | 2 | 3 | 4 | 5;
export type ButtonStyle = "primary" | "default" | "danger";
/** single → string, multi → string[], text → string, number → number, toggle → boolean */
export type AnswerValue = string | number | boolean | string[];
export type Answers = Record<string, AnswerValue>;
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
/**
 * A value §10 lets v1 add to a list of reasons or codes, which this version
 * does not list. The lenient readers (parse*) can return one; a bot treats it
 * as "something changed".
 */
export type Unlisted = string & Record<never, never>;

// ---------- manifest.schema.json ----------

/** show_if. */
export interface Condition {
  question: string;
  in: Array<string | number | boolean>;
}

/** A rule's `if`: without `in` it matches whenever the question has an answer. */
export interface RuleCondition {
  question: string;
  in?: Array<string | number | boolean>;
}

export interface Option {
  value: string;
  label: Text;
}

interface QuestionBase {
  id: string;
  label: Text;
  help?: Text;
  required?: boolean;
  show_if?: Condition;
}
export type SingleQuestion = QuestionBase & { type: "single"; options: Option[]; default?: string };
export type MultiQuestion = QuestionBase & { type: "multi"; options: Option[]; default?: string[] };
export type TextQuestion = QuestionBase & { type: "text"; default?: string };
export type NumberQuestion = QuestionBase & {
  type: "number";
  default?: number;
  min?: number;
  max?: number;
  /** The answer must be a whole number (§3 Questions). */
  integer?: boolean;
};
export type ToggleQuestion = QuestionBase & { type: "toggle"; default?: boolean };
export type Question = SingleQuestion | MultiQuestion | TextQuestion | NumberQuestion | ToggleQuestion;
export type QuestionType = Question["type"];

export interface Rule {
  if: RuleCondition;
  then: {
    autonomy?: Level;
    reclass?: { action: string; class: ActionClass };
    /** Exactly one of `max` and `max_from`. */
    limit?: { action: string; per: Period; max?: number; max_from?: string };
  };
}

export interface Setup {
  questions?: Question[];
  /** Absent: { max: 1, default: 1 }. */
  autonomy?: { max: Level; default: Level };
  rules?: Rule[];
}

export interface Listing {
  name: Text;
  role: Text;
  category: string;
  tagline: Text;
  description: Text;
  avatar?: { emoji: string; color?: string };
  skills?: Text[];
  how_it_works?: Array<{ title: Text; body: Text }>;
  faq?: Array<{ q: Text; a: Text }>;
  changelog?: Text;
}

export interface Connection {
  id: string;
  title: Text;
  connectors: string[];
  required?: boolean;
  show_if?: Condition;
}

export type ParamType = "text" | "longtext" | "number" | "money" | "datetime" | "list" | "boolean";

export interface Param {
  /** The bot's or the tool's own argument name: 1 to 64 characters, no control characters. */
  name: string;
  label: Text;
  /** How the approval card shows the value; the value itself may be any JSON. */
  type: ParamType;
  editable?: boolean;
  /** Absent from a request: invalid_params. */
  required?: boolean;
  /**
   * The values the owner picks from when editing: one for a text, several for a list; no other type has them.
   * The card shows a value by its label. A value the bot sends need not be one of them. 1 to 200.
   */
  options?: Option[];
}

export interface ActionLimit {
  per: Period;
  /** An integer unless unit is "amount". */
  max: number;
  /** Default "count". */
  unit?: "count" | "amount";
  /** Required when unit is "amount", forbidden otherwise. */
  amount_param?: string;
}

export interface ManifestAction {
  id: string;
  title: Text;
  class: ActionClass;
  via: "bot" | { connection: string; tool: string };
  params?: Param[];
  /** Required when class is "spend_or_send". */
  limit?: ActionLimit;
  expires_in_s?: number;
}

export interface ScheduleOption {
  id: string;
  label: Text;
  cron: string[];
}

export interface Schedule {
  trigger: "schedule" | "event" | "on_demand";
  /** Required and non-empty when trigger is "schedule", not allowed otherwise. */
  options?: ScheduleOption[];
  /** Required when there are several options. */
  default?: string;
  editable?: boolean;
}

export interface Labelled {
  id: string;
  label: Text;
}

export type ColumnType = "text" | "number" | "datetime" | "badge" | "score" | "link" | "person";

export interface View {
  id: string;
  title: Text;
  kpis?: Labelled[];
  filters?: Array<{ id: string; label: Text; type: "select"; options: Option[] }>;
  search?: boolean;
  /** At most 8, as kpis at most 6 and filters at most 4 (§3 Lengths). */
  columns: Array<{
    id: string;
    label: Text;
    type: ColumnType;
    /** The owner may sort by it; Kolta offers no sort on the others (§3 Views). */
    sortable?: boolean;
  }>;
  row_actions?: Array<{ id: string; label: Text; style?: ButtonStyle }>;
}

export interface Ui {
  suggestions?: Text[];
  stats?: Labelled[];
  views?: View[];
}

export interface Service {
  history?: number;
  turn_timeout_s?: number;
}

export interface Manifest {
  /** Ignored; lets an editor find the schema. */
  $schema?: string;
  protocol: "kolta.bot/v1";
  bot: { id: string; version: string };
  listing: Listing;
  setup?: Setup;
  connections?: Connection[];
  actions?: ManifestAction[];
  schedule?: Schedule;
  ui?: Ui;
  service?: Service;
}

// ---------- bot-api.schema.json: hire ----------

export type HireStatus = "active" | "paused" | "ended";
export type ConnectionStatus = "connected" | "expired" | "missing";

export interface HireLimit {
  action: string;
  per: Period;
  max: number;
  used: number;
}

/** §5: `connector` is null exactly while the connection is missing. */
export type HireConnection = { connector: string; status: Exclude<ConnectionStatus, "missing"> } | { connector: null; status: "missing" };

export interface Hire {
  id: string;
  seq: number;
  status: HireStatus;
  version: string;
  autonomy: Level;
  config: Answers;
  /** null for a bot without schedule options. */
  schedule: { option: string; timezone: string } | null;
  limits: HireLimit[];
  /** One entry for every connection of the Manifest that applies to this hire. */
  connections: Record<string, HireConnection>;
  owner: { id: string; display_name: string; locale: Locale; timezone: string };
  created_at: string;
}

export interface HireToken {
  value: string;
  expires_at: string;
}

// ---------- events.schema.json ----------

export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

export interface Message {
  id: string;
  role: "owner" | "bot";
  text: string;
  files?: FileRef[];
  /** Where the owner wrote it. */
  channel?: "web" | "telegram";
  time: string;
}

/**
 * §7.3. `approved` comes only for a `via: "bot"` action, which the bot then
 * executes. A connection action never arrives as `approved`: Kolta runs it at
 * the MCP Gateway, and the bot hears of it when it is `done` or `failed`.
 */
export type ActionStatus = "approved" | "denied" | "expired" | "cancelled" | "done" | "failed";
/** Any JSON: the Manifest's param type only says how the approval card shows it. */
export type ParamValue = JsonValue;

/** §7.3, carried by action.resolved. */
export interface Action {
  id: string;
  action: string;
  status: ActionStatus;
  params: Record<string, ParamValue>;
  edited: string[];
  decided_by: "owner" | "auto" | "system";
  decided_at: string;
  /**
   * Filled only when Kolta executed it, so only for a connection action: on
   * `done` the tool result as the connector returned it (any JSON), on
   * `failed` an ActionFailure. null otherwise.
   */
  result: unknown;
}

/**
 * §7.3: the `result` of a connection action that `failed`. With `outcome`
 * `unknown` nobody can tell whether the call reached the service, and the bot
 * must say so instead of claiming either way.
 */
export interface ActionFailure {
  error: string;
  outcome: GatewayOutcome;
  /** A short description. */
  detail?: string;
  /** The tool's own explanation, when the tool itself reported the error. */
  result?: unknown;
}

export type HireSyncReason =
  | "created"
  | "config"
  | "autonomy"
  | "schedule"
  | "paused"
  | "resumed"
  | "ended"
  | "connection"
  | "version"
  | "owner"
  | "resync";

export interface EventData {
  "hire.sync": { reason: HireSyncReason };
  "message.created": { message: Message; history: Message[] };
  "card.action": { message_id: string; card_id: string; button_id: string; value?: string };
  "action.resolved": { action: Action };
  /** `option` is null for "Run now" on a bot without schedule options. */
  "schedule.due": { run_id: string; option: string | null; due_at: string; manual: boolean; missed: number };
  "view.query": {
    view: string;
    filters: Record<string, string>;
    search: string;
    sort: { column: string; direction: "asc" | "desc" } | null;
    cursor: string | null;
    /** 1..200. */
    limit: number;
  };
  "view.action": { view: string; row_id: string; action_id: string };
  ping: Record<string, never>;
}

export type EventType = keyof EventData;

export type EventOf<T extends EventType> = {
  protocol: "kolta.bot/v1";
  id: string;
  type: T;
  time: string;
  attempt: number;
  deadline_ms: number;
  bot: { id: string; version: string };
  /** A ping is about the bot, not a hire. */
  hire: T extends "ping" ? null : Hire;
  token: T extends "ping" ? null : HireToken;
  data: EventData[T];
};

/** An event Kolta sends to a bot service. */
export type KoltaEvent = { [T in EventType]: EventOf<T> }[EventType];

/** An event as parseEvent reads it: a hire.sync reason may be one this version does not list (§10). */
export type ReceivedEvent =
  | Exclude<KoltaEvent, { type: "hire.sync" }>
  | (Omit<EventOf<"hire.sync">, "data"> & { data: { reason: HireSyncReason | Unlisted } });

// ---------- bot-events.schema.json ----------

export type Tone = "info" | "good" | "warn" | "bad";

export interface Card {
  id: string;
  title: string;
  subtitle?: string;
  avatar?: { text: string; color?: string };
  body?: string;
  /** 0..100, drawn as a bar. */
  score?: { value: number; label?: string };
  /** At most 3 headline numbers. */
  metrics?: Array<{ label: string; value: string; note?: string; tone?: Tone }>;
  badges?: Array<{ text: string; tone?: Tone }>;
  /** At most 8. */
  tags?: string[];
  /** At most 12. */
  fields?: Array<{ label: string; value: string }>;
  steps?: { items: string[]; current: number };
  link?: { url: string; label?: string };
  /** At most 4, ids unique within the card. */
  buttons?: Array<{ id: string; label: string; style?: ButtonStyle; value?: string }>;
}

export type AttentionResolve =
  | { kind: "connection"; connection: string }
  | { kind: "setup"; question: string }
  | { kind: "link"; url: string; label: Text };

interface BotEventBase {
  id?: string;
  in_reply_to?: string;
}
export interface MessageDeltaEvent extends BotEventBase {
  type: "message.delta";
  message_id?: string;
  delta: string;
}
export type FinishReason = "stop" | "length" | "cancelled" | "error";

export interface MessageCompleteEvent extends BotEventBase {
  type: "message.complete";
  message_id?: string;
  text?: string;
  cards?: Card[];
  /** File ids from POST /hires/{hire_id}/files. */
  files?: string[];
  /** Plain strings in the owner's language. */
  suggestions?: string[];
  finish_reason?: FinishReason;
}
export interface ErrorEvent extends BotEventBase {
  type: "error";
  /** snake_case, at most 64 characters. Open: Kolta's own are canceled, deadline_exceeded, bot_unavailable, bad_response. */
  code: string;
  message: string;
  retryable: boolean;
}
export interface ProgressEvent extends BotEventBase {
  type: "progress";
  text: string;
}
export interface ReportEvent extends BotEventBase {
  type: "report";
  title: string;
  summary: string;
  cards?: Card[];
  files?: string[];
  run_id?: string;
  /** The report belongs on the owner's home page. */
  highlight?: boolean;
}
export interface StatsEvent extends BotEventBase {
  type: "stats";
  items: Array<{ id: string; value: number | string; unit?: string; trend?: "up" | "down" | "flat" }>;
}
export interface AttentionEvent extends BotEventBase {
  type: "attention";
  code: string;
  title: string;
  detail: string;
  severity: "warning" | "blocking";
  resolve?: AttentionResolve;
}
export interface AttentionClearEvent extends BotEventBase {
  type: "attention.clear";
  code: string;
}

export type BotEvent =
  | MessageDeltaEvent
  | MessageCompleteEvent
  | ErrorEvent
  | ProgressEvent
  | ReportEvent
  | StatsEvent
  | AttentionEvent
  | AttentionClearEvent;
export type BotEventType = BotEvent["type"];

// ---------- bot-api.schema.json: bodies ----------

/** POST /hires/{hire_id}/events, and the inline JSON answer to an event. */
export interface EventBatch {
  events: BotEvent[];
}

export interface ActionRequest {
  idempotency_key: string;
  action: string;
  /** Params the Manifest does not declare are allowed. */
  params: Record<string, ParamValue>;
  note?: string;
}

export type AskReason = "needs_level_2" | "needs_level_3" | "needs_level_4" | "needs_level_5" | "over_limit" | "always_ask";
export type DenyReason = "hire_paused" | "hire_ended" | "unknown_action" | "invalid_params" | "connection_missing";
/** The deny reasons for which nothing is recorded: their action_id is null. */
export type UnrecordedReason = "unknown_action" | "invalid_params";

export type ActionResponse =
  | { action_id: string; decision: "run"; reason: "allowed"; expires_at: null }
  /** expires_at: when the request lapses. */
  | { action_id: string; decision: "ask"; reason: AskReason; expires_at: string }
  | { action_id: string; decision: "deny"; reason: Exclude<DenyReason, UnrecordedReason>; expires_at: null }
  | { action_id: null; decision: "deny"; reason: UnrecordedReason; expires_at: null };

/** An ActionResponse as parseActionResponse reads it: the reason may be one this version does not list (§10). */
export type ReceivedActionResponse =
  | ActionResponse
  | { action_id: string | null; decision: "run" | "ask" | "deny"; reason: Unlisted; expires_at: string | null };

/** POST /actions/{action_id}/result */
export interface ActionResult {
  status: "done" | "failed";
  summary: string;
}

/** The answer to POST /actions/{action_id}/result. */
export interface ActionResultAccepted {
  ok: true;
}

/** The answer to POST /hires/{hire_id}/events. */
export interface EventsAccepted {
  accepted: number;
}

export interface BadgeCell {
  text: string;
  tone: Tone;
}
export interface LinkCell {
  url: string;
  label: string;
}
export interface PersonCell {
  name: string;
  subtitle?: string;
  avatar?: { text: string; color?: string };
}
/**
 * By the column's type: text a string, number a number, datetime an ISO 8601
 * string, score a number 0..100, badge, link, person. null is empty.
 */
export type Cell = string | number | BadgeCell | LinkCell | PersonCell | null;

export interface ViewQueryAnswer {
  kpis?: Record<string, number | string>;
  rows: Array<{ id: string; cells: Record<string, Cell> }>;
  /** Absent or null: there is no more. */
  next_cursor?: string | null;
  total?: number;
  /** RFC 3339: when the bot last refreshed this data. */
  as_of?: string;
}

export interface ViewActionAnswer {
  refresh?: boolean;
  toast?: Text;
  events?: BotEvent[];
}

export interface HireList {
  hires: Hire[];
  next_cursor: string | null;
}

export interface FileUploaded {
  file_id: string;
}

export type VersionState = "draft" | "published" | "retired";

export interface Me {
  id: string;
  /** Every version, oldest first. */
  versions: Array<{ version: string; state: VersionState }>;
  service_url: string;
}

/** Me as parseMe reads it: a version state may be one this version does not list (§10). */
export type ReceivedMe = Omit<Me, "versions"> & { versions: Array<{ version: string; state: VersionState | Unlisted }> };

export interface ErrorBody {
  error: string;
  message?: string;
  at?: string;
}

/** §4 Keys: an ML-DSA-65 public key, the one kind v1 knows. */
export interface PublicJwk {
  kty: "AKP";
  alg: "ML-DSA-65";
  /** The 1952-byte public key, base64url. */
  pub: string;
  kid: string;
}

export interface PrivateJwk extends PublicJwk {
  /** The 32-byte seed, base64url. */
  priv: string;
}

export interface Jwks {
  keys: PublicJwk[];
}

// ---------- bot-api.schema.json: the MCP Gateway (§9) ----------

/** POST <gateway>/v1/call, sent with the hire token as `Authorization: Bearer`. */
export interface GatewayCallRequest {
  /** A connection id of the Manifest. */
  connection: string;
  tool: string;
  /** The tool's own arguments: any JSON. */
  arguments: Record<string, ParamValue>;
  /** The call runs at most once per key. 1 to 128 characters, no control characters (the gateway's limit, tighter than §7.2's). */
  idempotency_key: string;
  /** Shown as the bot's words on the approval card. At most 2,000 characters; line breaks and tabs are the only control characters allowed. */
  note?: string;
}

/** Whether a failed call may have reached the outside service. */
export type GatewayOutcome = "not_sent" | "sent" | "unknown";

/**
 * The gateway's answer to POST /v1/call, by `status`: 200 done, 502 failed,
 * 202 pending_approval (the owner is asked; action.resolved brings the
 * result), 403 denied. A 409 is an ErrorBody whose `error` is
 * `connection_missing` or `connection_expired`: read it with parseErrorBody.
 */
export type GatewayCallAnswer =
  | {
      status: "done";
      /** The MCP tool result as the connector gave it (`content`, and `structuredContent` when the tool has one). */
      result: unknown;
    }
  | {
      status: "failed";
      error: string;
      outcome: GatewayOutcome;
      /** The gateway's own words on an upstream failure (method, HTTP status, JSON-RPC code), never the upstream's text. */
      detail?: string;
      /** With `error: "tool_error"`: the MCP tool result, carrying the tool's own explanation (`isError: true`). */
      result?: unknown;
    }
  | { status: "pending_approval"; action_id: string }
  | { status: "denied"; reason: DenyReason };

/** A GatewayCallAnswer as parseGatewayCallAnswer reads it: a deny reason may be one this version does not list (§10). */
export type ReceivedGatewayCallAnswer = Exclude<GatewayCallAnswer, { status: "denied" }> | { status: "denied"; reason: DenyReason | Unlisted };

// ---------- library results ----------

export interface ValidationError {
  /** JSON Pointer into the value that was checked ("" is the value itself). */
  at: string;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; errors: ValidationError[] };
