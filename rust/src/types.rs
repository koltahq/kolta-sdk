//! The JSON of `kolta.bot/v1`: what a bot receives and sends.
//!
//! Reading is lenient, as section 10 asks: unknown fields are ignored, and a list v1 may extend (a `hire.sync` reason,
//! an action's reason, a version's state) is a plain string.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

macro_rules! strings {
    ($(#[$meta:meta])* $name:ident { $($(#[$inner:meta])* $variant:ident),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub enum $name { $($(#[$inner])* $variant),+ }
    };
}

/// A text, in one language or in several.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Text {
    Plain(String),
    Localized {
        vi: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        en: Option<String>,
    },
}

impl<T: Into<String>> From<T> for Text {
    fn from(text: T) -> Self {
        Self::Plain(text.into())
    }
}

/// A number or a text the bot already formatted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum NumberOrText {
    Number(Number),
    Text(String),
}

impl From<i64> for NumberOrText {
    fn from(value: i64) -> Self {
        Self::Number(value.into())
    }
}

impl From<&str> for NumberOrText {
    fn from(value: &str) -> Self {
        Self::Text(value.into())
    }
}

impl From<String> for NumberOrText {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}

// ---------- keys ----------

/// An ML-DSA-65 public key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicJwk {
    /// `AKP`.
    pub kty: String,
    /// `ML-DSA-65`.
    pub alg: String,
    /// The 1952-byte public key, base64url.
    #[serde(rename = "pub")]
    pub public: String,
    pub kid: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Jwks {
    pub keys: Vec<PublicJwk>,
}

// ---------- the hire ----------

strings!(HireStatus { Active, Paused, Ended });
strings!(Period { Day, Week, Month });
strings!(ConnectionStatus { Connected, Expired, Missing });
strings!(Locale { Vi, En });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireSchedule {
    pub option: String,
    pub timezone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireLimit {
    pub action: String,
    pub per: Period,
    pub max: Number,
    pub used: Number,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireConnection {
    /// None exactly while the connection is missing.
    pub connector: Option<String>,
    pub status: ConnectionStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    pub id: String,
    pub display_name: String,
    pub locale: Locale,
    pub timezone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hire {
    pub id: String,
    pub seq: u64,
    pub status: HireStatus,
    pub version: String,
    /// 1 to 5.
    pub autonomy: u8,
    /// The owner's answers by question id: a string, a number, a boolean or a list of strings.
    pub config: BTreeMap<String, Value>,
    /// None for a bot without schedule options.
    pub schedule: Option<HireSchedule>,
    pub limits: Vec<HireLimit>,
    pub connections: BTreeMap<String, HireConnection>,
    pub owner: Owner,
    pub created_at: String,
}

/// The token for the MCP Gateway (section 9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireToken {
    pub value: String,
    pub expires_at: String,
}

// ---------- events: Kolta to bot ----------

strings!(Role { Owner, Bot });
strings!(Channel { Web, Telegram });
strings!(ActionStatus { Approved, Denied, Expired, Cancelled, Done, Failed });
strings!(DecidedBy { Owner, Auto, System });
strings!(
    /// Whether a failed call may have reached the outside service.
    Outcome {
        NotSent,
        Sent,
        /// Nobody can tell, and the bot must say so.
        Unknown,
    }
);
strings!(Direction { Asc, Desc });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRef {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<Channel>,
    pub time: String,
}

/// Section 7.3. `Approved` comes only for a `via: "bot"` action, which the bot then executes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub id: String,
    pub action: String,
    pub status: ActionStatus,
    pub params: Map<String, Value>,
    pub edited: Vec<String>,
    pub decided_by: DecidedBy,
    pub decided_at: String,
    /// Filled only when Kolta executed it: the tool's result on `Done`, an [`ActionFailure`] on `Failed`.
    pub result: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionFailure {
    pub error: String,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireSyncData {
    /// created, config, autonomy, schedule, paused, resumed, ended, connection, version, owner, resync, or a later one.
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageCreatedData {
    pub message: Message,
    pub history: Vec<Message>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardActionData {
    pub message_id: String,
    pub card_id: String,
    pub button_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionResolvedData {
    pub action: Action,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduleDueData {
    pub run_id: String,
    /// None for "Run now" on a bot without schedule options.
    pub option: Option<String>,
    pub due_at: String,
    pub manual: bool,
    pub missed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewSort {
    pub column: String,
    pub direction: Direction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewQueryData {
    pub view: String,
    pub filters: BTreeMap<String, String>,
    pub search: String,
    pub sort: Option<ViewSort>,
    pub cursor: Option<String>,
    /// 1 to 200.
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewActionData {
    pub view: String,
    pub row_id: String,
    pub action_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotVersion {
    pub id: String,
    pub version: String,
}

// ---------- bot events: bot to Kolta ----------

strings!(Tone { Info, Good, Warn, Bad });
strings!(ButtonStyle { Primary, Default, Danger });
strings!(FinishReason { Stop, Length, Cancelled, Error });
strings!(Trend { Up, Down, Flat });
strings!(Severity { Warning, Blocking });

macro_rules! sent {
    ($($(#[$meta:meta])* $name:ident { $($(#[$inner:meta])* $field:ident : $type:ty),+ $(,)? })+) => {
        $(
            $(#[$meta])*
            #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
            pub struct $name { $($(#[$inner])* pub $field: $type),+ }
        )+
    };
}

sent! {
    #[derive(Default, Eq)]
    Avatar {
        text: String,
        /// `#RRGGBB`.
        #[serde(skip_serializing_if = "Option::is_none")]
        color: Option<String>,
    }
    #[derive(Eq)]
    Score {
        /// 0 to 100, drawn as a bar.
        value: Number,
        #[serde(skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    }
    #[derive(Default, Eq)]
    Metric {
        label: String,
        value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tone: Option<Tone>,
    }
    #[derive(Default, Eq)]
    Badge {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tone: Option<Tone>,
    }
    #[derive(Default, Eq)]
    Field { label: String, value: String }
    #[derive(Default, Eq)]
    Steps { items: Vec<String>, current: u32 }
    #[derive(Default, Eq)]
    Link {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    }
    #[derive(Default, Eq)]
    Button {
        id: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        style: Option<ButtonStyle>,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    }
    /// At most 3 metrics, 8 tags, 12 fields and 4 buttons, whose ids are unique within the card.
    #[derive(Default, Eq)]
    Card {
        id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        subtitle: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar: Option<Avatar>,
        #[serde(skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        score: Option<Score>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        metrics: Vec<Metric>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        badges: Vec<Badge>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        tags: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fields: Vec<Field>,
        #[serde(skip_serializing_if = "Option::is_none")]
        steps: Option<Steps>,
        #[serde(skip_serializing_if = "Option::is_none")]
        link: Option<Link>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        buttons: Vec<Button>,
    }
    /// The end of a message: the whole of it, or what follows its deltas.
    #[derive(Default, Eq)]
    MessageComplete {
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        cards: Vec<Card>,
        /// File ids from an upload.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<String>,
        /// Plain strings in the owner's language.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        suggestions: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        finish_reason: Option<FinishReason>,
    }
    #[derive(Default, Eq)]
    Report {
        title: String,
        summary: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        cards: Vec<Card>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        /// The report belongs on the owner's home page.
        #[serde(skip_serializing_if = "Option::is_none")]
        highlight: Option<bool>,
    }
    #[derive(Eq)]
    Stat {
        id: String,
        value: NumberOrText,
        #[serde(skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        trend: Option<Trend>,
    }
    #[derive(Eq)]
    Attention {
        code: String,
        title: String,
        detail: String,
        severity: Severity,
        #[serde(skip_serializing_if = "Option::is_none")]
        resolve: Option<AttentionResolve>,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AttentionResolve {
    Connection { connection: String },
    Setup { question: String },
    Link { url: String, label: Text },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum BotEventKind {
    #[serde(rename = "message.delta")]
    MessageDelta {
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        delta: String,
    },
    #[serde(rename = "message.complete")]
    MessageComplete(MessageComplete),
    #[serde(rename = "error")]
    Error {
        /// snake_case.
        code: String,
        message: String,
        retryable: bool,
    },
    #[serde(rename = "progress")]
    Progress { text: String },
    #[serde(rename = "report")]
    Report(Report),
    #[serde(rename = "stats")]
    Stats { items: Vec<Stat> },
    #[serde(rename = "attention")]
    Attention(Attention),
    #[serde(rename = "attention.clear")]
    AttentionClear { code: String },
}

/// An event a bot sends (section 6.1). `say`, `delta` and the other functions of the crate make the common ones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotEvent {
    /// Kolta ignores an id it has seen. `post_events` gives one to an event without.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(flatten)]
    pub kind: BotEventKind,
}

impl From<BotEventKind> for BotEvent {
    fn from(kind: BotEventKind) -> Self {
        Self { id: None, in_reply_to: None, kind }
    }
}

impl From<MessageComplete> for BotEvent {
    fn from(message: MessageComplete) -> Self {
        BotEventKind::MessageComplete(message).into()
    }
}

impl From<Report> for BotEvent {
    fn from(report: Report) -> Self {
        BotEventKind::Report(report).into()
    }
}

impl From<Attention> for BotEvent {
    fn from(attention: Attention) -> Self {
        BotEventKind::Attention(attention).into()
    }
}

// ---------- views ----------

/// A cell, by its column's type: a datetime is an ISO 8601 `Text`, a score a `Number` from 0 to 100.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Cell {
    Text(String),
    Number(Number),
    Badge {
        text: String,
        tone: Tone,
    },
    Link {
        url: String,
        label: String,
    },
    Person {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        subtitle: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar: Option<Avatar>,
    },
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Row {
    pub id: String,
    pub cells: BTreeMap<String, Cell>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewQueryAnswer {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub kpis: BTreeMap<String, NumberOrText>,
    pub rows: Vec<Row>,
    /// None: there is no more.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// RFC 3339: when the bot last refreshed this data.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewActionAnswer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toast: Option<Text>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<BotEvent>,
}

// ---------- the Bot API ----------

strings!(Decision { Run, Ask, Deny });
strings!(ActionOutcome { Done, Failed });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventBatch {
    pub events: Vec<BotEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionRequest {
    /// The same key always returns the same action: it is never created or run twice.
    pub idempotency_key: String,
    pub action: String,
    pub params: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// The answer to a proposal: `Run` it now, do nothing on `Ask` (`action.resolved` follows) and on `Deny`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionResponse {
    pub action_id: Option<String>,
    pub decision: Decision,
    pub reason: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionResult {
    pub status: ActionOutcome,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionResultAccepted {
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventsAccepted {
    pub accepted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileUploaded {
    pub file_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HireList {
    pub hires: Vec<Hire>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionInfo {
    pub version: String,
    /// draft, published, retired, or a later one.
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Me {
    pub id: String,
    pub versions: Vec<VersionInfo>,
    pub service_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

/// The body of `POST <gateway>/v1/call` (section 9), sent with the hire token as Bearer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayCallRequest {
    pub connection: String,
    pub tool: String,
    pub arguments: Map<String, Value>,
    pub idempotency_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GatewayCallAnswer {
    Done { result: Value },
    Failed(ActionFailure),
    PendingApproval { action_id: String },
    Denied { reason: String },
}
