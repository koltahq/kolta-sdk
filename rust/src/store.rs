//! What a bot remembers between requests: event ids already accepted, and each hire's newest state (section 5.3).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use http::StatusCode;
use tokio::time::Instant;

use crate::bot::BoxError;

const SEEN_TTL: Duration = Duration::from_secs(15 * 60);

/// An answer as sent, kept to answer a redelivery with. `body` is JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedAnswer {
    pub status: StatusCode,
    pub body: Option<Bytes>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeenRecord {
    /// The highest attempt accepted for this event id.
    pub attempt: u64,
    /// Set once the event was handled.
    pub answer: Option<RecordedAnswer>,
}

/// Event ids already accepted. Keep a record at least 15 minutes. A bot on several instances shares one store.
pub trait SeenStore: Send + Sync {
    fn get<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<SeenRecord>, BoxError>>;
    fn set<'a>(&'a self, event_id: &'a str, record: SeenRecord) -> BoxFuture<'a, Result<(), BoxError>>;
}

/// The highest `hire.seq` seen per hire.
pub trait HireSeqStore: Send + Sync {
    /// Records `seq` and answers true, or answers false when a higher one was seen. Atomic in a shared store.
    fn advance<'a>(&'a self, hire_id: &'a str, seq: u64) -> BoxFuture<'a, Result<bool, BoxError>>;
}

#[derive(Debug, Default)]
struct Seen {
    entries: HashMap<String, Entry>,
    /// Every write in order; one a later write of the same id replaced is stale.
    order: VecDeque<(u64, String)>,
    writes: u64,
    bytes: usize,
}

#[derive(Debug)]
struct Entry {
    record: SeenRecord,
    at: Instant,
    /// Which write it was.
    write: u64,
}

impl Seen {
    fn remove(&mut self, event_id: &str) {
        if let Some(entry) = self.entries.remove(event_id) {
            self.bytes -= size(&entry.record);
        }
    }
}

fn size(record: &SeenRecord) -> usize {
    record.answer.as_ref().and_then(|a| a.body.as_ref()).map_or(0, Bytes::len)
}

/// In this process, bounded by count and bytes: under heavy load an id can be forgotten before 15 minutes.
#[derive(Debug)]
pub struct MemorySeenStore {
    seen: Mutex<Seen>,
    max_entries: usize,
    max_bytes: usize,
}

impl Default for MemorySeenStore {
    fn default() -> Self {
        Self::new(10_000, 16 * 1024 * 1024)
    }
}

impl MemorySeenStore {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self { seen: Mutex::default(), max_entries, max_bytes }
    }

    fn read(&self, event_id: &str) -> Option<SeenRecord> {
        let seen = self.seen.lock().unwrap();
        seen.entries.get(event_id).filter(|entry| entry.at.elapsed() <= SEEN_TTL).map(|entry| entry.record.clone())
    }

    fn write(&self, event_id: &str, record: SeenRecord) {
        let mut seen = self.seen.lock().unwrap();
        seen.remove(event_id);
        seen.bytes += size(&record);
        seen.writes += 1;
        let write = seen.writes;
        seen.entries.insert(event_id.to_owned(), Entry { record, at: Instant::now(), write });
        seen.order.push_back((write, event_id.to_owned()));
        // The write just made always stays.
        while seen.order.len() > 1 {
            let (write, oldest) = &seen.order[0];
            let current = seen.entries.get(oldest).filter(|entry| entry.write == *write);
            let full = seen.entries.len() > self.max_entries || seen.bytes > self.max_bytes;
            if current.is_some_and(|entry| !full && entry.at.elapsed() <= SEEN_TTL) {
                break;
            }
            let current = current.is_some();
            let (_, oldest) = seen.order.pop_front().expect("more than one");
            if current {
                seen.remove(&oldest);
            }
        }
    }
}

impl SeenStore for MemorySeenStore {
    fn get<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<SeenRecord>, BoxError>> {
        Box::pin(async { Ok(self.read(event_id)) })
    }

    fn set<'a>(&'a self, event_id: &'a str, record: SeenRecord) -> BoxFuture<'a, Result<(), BoxError>> {
        Box::pin(async {
            self.write(event_id, record);
            Ok(())
        })
    }
}

/// In this process: one number per hire.
#[derive(Debug, Default)]
pub struct MemoryHireSeqStore(Mutex<HashMap<String, u64>>);

impl HireSeqStore for MemoryHireSeqStore {
    fn advance<'a>(&'a self, hire_id: &'a str, seq: u64) -> BoxFuture<'a, Result<bool, BoxError>> {
        Box::pin(async move {
            let mut highest = self.0.lock().unwrap();
            let known = highest.entry(hire_id.to_owned()).or_insert(seq);
            *known = seq.max(*known);
            Ok(*known == seq)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn memory_seen_store_is_bounded() {
        let store = MemorySeenStore::new(2, 10);
        let kept = |ids: &str| ids.chars().filter(|id| store.read(&id.to_string()).is_some()).collect::<String>();
        let record = |attempt| SeenRecord { attempt, answer: None };
        store.write("a", record(1));
        store.write("b", record(1));
        store.write("a", record(2));
        store.write("c", record(1));
        assert_eq!(kept("abc"), "ac");
        let big = RecordedAnswer { status: StatusCode::OK, body: Some(Bytes::from_static(&[0; 11])) };
        store.write("d", SeenRecord { attempt: 1, answer: Some(big) });
        assert_eq!(kept("acd"), "d");
        tokio::time::advance(SEEN_TTL + Duration::from_secs(1)).await;
        assert_eq!(kept("d"), "");
        store.write("e", record(1));
        let seen = store.seen.lock().unwrap();
        assert_eq!((seen.entries.len(), seen.order.len(), seen.bytes), (1, 1, 0));
    }

    #[tokio::test]
    async fn memory_hire_seq_store_keeps_the_highest() {
        let store = MemoryHireSeqStore::default();
        for (seq, fresh) in [(5, true), (4, false), (5, true), (6, true), (5, false)] {
            assert_eq!(store.advance("h", seq).await.unwrap(), fresh);
        }
    }
}
