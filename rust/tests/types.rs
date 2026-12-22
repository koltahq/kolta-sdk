//! types.rs against the protocol's JSON Schemas: every field and every listed value of every body goes through the type
//! that mirrors it and comes back the same.

mod kit;

use std::collections::BTreeMap;

use kit::contract;
use kolta_sdk::types::*;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

struct Schemas(BTreeMap<String, Value>);

impl Schemas {
    fn load() -> Self {
        let names = ["manifest", "events", "bot-events", "bot-api"];
        Self(names.iter().map(|n| (format!("{n}.schema.json"), contract(&format!("schema/{n}.schema.json")))).collect())
    }

    /// Values that together show every property and every listed value of `node`.
    fn samples(&self, home: &str, node: &Value) -> Vec<Value> {
        if let Some(target) = node["$ref"].as_str() {
            let (file, pointer) = target.split_once('#').unwrap_or((target, ""));
            let home = if file.is_empty() { home } else { file };
            return self.samples(home, self.0[home].pointer(pointer).unwrap());
        }
        // The rules beside a reference only narrow it.
        if let Some(whole) = node["allOf"].get(0).filter(|_| node.get("type").is_none()) {
            return self.samples(home, whole);
        }
        if node.get("then").is_some() && node.get("type").is_none() {
            return [&node["then"], &node["else"]].iter().flat_map(|n| self.samples(home, n)).collect();
        }
        if let Some(value) = node.get("const") {
            return vec![value.clone()];
        }
        if let Some(values) = node["enum"].as_array() {
            return values.clone();
        }
        for key in ["oneOf", "anyOf"] {
            if let Some(branches) = node[key].as_array() {
                let samples = branches.iter().flat_map(|branch| {
                    // A branch that only narrows what stands beside it.
                    let mut whole = node.clone();
                    whole.as_object_mut().unwrap().remove(key);
                    if branch.get("$ref").is_some() || !whole["properties"].is_object() {
                        return self.samples(home, branch);
                    }
                    for (name, property) in branch["properties"].as_object().into_iter().flatten() {
                        whole["properties"][name] = property.clone();
                    }
                    self.samples(home, &whole)
                });
                return samples.collect();
            }
        }
        if let Some(types) = node["type"].as_array() {
            let one = |kind: &Value| {
                let mut one = node.clone();
                one["type"] = kind.clone();
                self.samples(home, &one)
            };
            return types.iter().flat_map(one).collect();
        }
        match node["type"].as_str() {
            Some("null") => vec![Value::Null],
            Some("boolean") => vec![json!(true), json!(false)],
            Some("integer") => vec![json!(3)],
            Some("number") => vec![json!(3), json!(2.5)],
            Some("string") => vec![json!("x")],
            Some("array") => vec![Value::Array(self.samples(home, &node["items"]))],
            Some("object") => self.objects(home, node),
            // Any JSON.
            _ => vec![json!({ "any": [1, null] })],
        }
    }

    fn objects(&self, home: &str, node: &Value) -> Vec<Value> {
        let mut fields: Vec<(String, Vec<Value>)> = Vec::new();
        for (name, property) in node["properties"].as_object().into_iter().flatten() {
            fields.push((name.clone(), self.samples(home, property)));
        }
        if node["additionalProperties"].is_object() {
            let values = self.samples(home, &node["additionalProperties"]);
            fields.extend(values.into_iter().enumerate().map(|(i, v)| (format!("key{i}"), vec![v])));
        }
        let count = fields.iter().map(|(_, values)| values.len()).max().unwrap_or(1);
        let nth = |i: usize| fields.iter().map(|(name, values)| (name.clone(), values[i % values.len()].clone())).collect::<Map<_, _>>();
        (0..count).map(|i| Value::Object(nth(i))).collect()
    }
}

/// Absent and null say the same wherever a type may leave a field out.
fn without_nulls(value: &Value) -> Value {
    match value {
        Value::Object(fields) => fields.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), without_nulls(v))).collect(),
        Value::Array(items) => items.iter().map(without_nulls).collect(),
        other => other.clone(),
    }
}

fn round_trip<T: Serialize + DeserializeOwned>(value: &Value) {
    let read: T = serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{}: {e}: {value}", std::any::type_name::<T>()));
    assert_eq!(without_nulls(&serde_json::to_value(&read).unwrap()), without_nulls(value));
}

macro_rules! mirrors {
    ($schemas:expr, $($file:literal { $($definition:ident => $type:ty),+ $(,)? })+) => {
        $($({
            let home = concat!($file, ".schema.json");
            let samples = $schemas.samples(home, &$schemas.0[home]["$defs"][stringify!($definition)]);
            assert!(!samples.is_empty());
            samples.iter().for_each(round_trip::<$type>);
        })+)+
    };
}

#[test]
fn every_field_and_listed_value() {
    let schemas = Schemas::load();
    mirrors!(schemas,
        "events" {
            HireSyncData => HireSyncData, MessageCreatedData => MessageCreatedData, CardActionData => CardActionData,
            ActionResolvedData => ActionResolvedData, ScheduleDueData => ScheduleDueData, ViewQueryData => ViewQueryData,
            ViewActionData => ViewActionData,
        }
        "bot-events" {
            MessageDelta => BotEvent, MessageComplete => BotEvent, Error => BotEvent, Progress => BotEvent, Report => BotEvent,
            Stats => BotEvent, Attention => BotEvent, AttentionClear => BotEvent,
        }
        "bot-api" {
            Hire => Hire, HireToken => HireToken, HireList => HireList, EventBatch => EventBatch, ActionRequest => ActionRequest,
            ActionResponse => ActionResponse, ActionResult => ActionResult, ActionResultAccepted => ActionResultAccepted,
            EventsAccepted => EventsAccepted, Action => Action, ActionFailure => ActionFailure, ViewQueryAnswer => ViewQueryAnswer,
            ViewActionAnswer => ViewActionAnswer, FileUploaded => FileUploaded, Me => Me, ErrorBody => ErrorBody, Jwks => Jwks,
            GatewayCallRequest => GatewayCallRequest, GatewayCallAnswer => GatewayCallAnswer,
        }
    );
}

#[test]
fn the_samples_reach_the_leaves() {
    let schemas = Schemas::load();
    let home = "bot-events.schema.json";
    let samples = json!(schemas.samples(home, &schemas.0[home]["$defs"]["MessageComplete"])).to_string();
    for expected in ["\"buttons\"", "\"danger\"", "\"warn\"", "\"cancelled\"", "\"current\"", "\"note\""] {
        assert!(samples.contains(expected), "{expected} in {samples}");
    }
}

#[test]
fn the_protocols_fixtures() {
    for (name, event) in contract("fixtures/bot-events.json").as_object().unwrap() {
        if name != "attention_resolve" {
            round_trip::<BotEvent>(event);
        }
    }
    let api = contract("fixtures/bot-api.json");
    round_trip::<EventBatch>(&api["eventBatch"]);
    round_trip::<Hire>(&api["hire"]);
    round_trip::<ViewQueryAnswer>(&api["viewQueryAnswer"]);
}

#[test]
fn a_later_v1_is_read() {
    // Section 10: v1 may add fields, and values to the lists of reasons.
    let mut hire = contract("fixtures/bot-api.json")["hire"].clone();
    hire["new"] = json!(1);
    hire["owner"]["new"] = json!(1);
    assert!(serde_json::from_value::<Hire>(hire).is_ok());
    assert!(serde_json::from_value::<HireSyncData>(json!({ "reason": "later" })).is_ok());
}
