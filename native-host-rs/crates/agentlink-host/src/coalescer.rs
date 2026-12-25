use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

pub const DEFAULT_DELTA_COALESCE_MS: u64 = 16;
pub const DEFAULT_DELTA_EARLY_FLUSH_BYTES: usize = 16 * 1024;

pub type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;
pub type OutboundSendFn = Arc<dyn Fn(&str, Value) + Send + Sync>;

fn system_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextKind {
    Delta,
    Thinking,
}

impl TextKind {
    fn as_str(self) -> &'static str {
        match self {
            TextKind::Delta => "delta",
            TextKind::Thinking => "thinking",
        }
    }
}

struct StreamBuffer {
    kind: Option<TextKind>,
    text: String,
    last_flush_at: i64,
    pending_due_at: Option<i64>,
}

impl Default for StreamBuffer {
    fn default() -> Self {
        Self {
            kind: None,
            text: String::new(),
            last_flush_at: i64::MIN / 4,
            pending_due_at: None,
        }
    }
}

/// Leading-edge immediate (0 ms TTFT) + frame-aligned trailing delta/thinking coalescer.
pub struct DeltaCoalescer {
    pub coalesce_ms: u64,
    pub early_flush_bytes: usize,
    now: ClockFn,
    send: OutboundSendFn,
    streams: Mutex<HashMap<String, StreamBuffer>>,
}

impl DeltaCoalescer {
    pub fn new(
        coalesce_ms: Option<u64>,
        early_flush_bytes: Option<usize>,
        now: Option<ClockFn>,
        send: OutboundSendFn,
    ) -> Self {
        Self {
            coalesce_ms: coalesce_ms.unwrap_or(DEFAULT_DELTA_COALESCE_MS).min(100),
            early_flush_bytes: early_flush_bytes
                .unwrap_or(DEFAULT_DELTA_EARLY_FLUSH_BYTES)
                .max(1024),
            now: now.unwrap_or_else(|| Arc::new(system_now_ms)),
            send,
            streams: Mutex::new(HashMap::new()),
        }
    }

    pub fn pending_stream_count(&self) -> usize {
        self.streams
            .lock()
            .map(|g| g.values().filter(|s| !s.text.is_empty()).count())
            .unwrap_or(0)
    }

    fn take_flush_payload(buf: &mut StreamBuffer, now: i64) -> Option<(TextKind, String)> {
        let kind = buf.kind.take()?;
        if buf.text.is_empty() {
            buf.pending_due_at = None;
            return None;
        }
        let text = std::mem::take(&mut buf.text);
        buf.last_flush_at = now;
        buf.pending_due_at = None;
        Some((kind, text))
    }

    pub fn emit(&self, id: &str, message: Value) {
        if self.coalesce_ms == 0 {
            (self.send)(id, message);
            return;
        }

        let is_event = message.get("kind").and_then(Value::as_str) == Some("event");
        if is_event {
            let ev_type = message
                .get("event")
                .and_then(Value::as_object)
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str);

            let text_kind = match ev_type {
                Some("delta") => Some(TextKind::Delta),
                Some("thinking") => Some(TextKind::Thinking),
                _ => None,
            };

            if let Some(kind) = text_kind {
                let text = message
                    .get("event")
                    .and_then(Value::as_object)
                    .and_then(|e| e.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();

                let mut to_send: Vec<Value> = Vec::new();
                {
                    let now = (self.now)();
                    let Ok(mut map) = self.streams.lock() else {
                        (self.send)(id, message);
                        return;
                    };
                    let buf = map.entry(id.to_string()).or_default();

                    if buf.kind.is_some() && buf.kind != Some(kind) {
                        if let Some((prev_kind, prev_text)) = Self::take_flush_payload(buf, now) {
                            to_send.push(json!({
                                "id": id,
                                "kind": "event",
                                "event": { "type": prev_kind.as_str(), "text": prev_text },
                            }));
                        }
                    }

                    // Leading-edge immediate flush when idle >= coalesce_ms.
                    if buf.text.is_empty()
                        && buf.pending_due_at.is_none()
                        && now.saturating_sub(buf.last_flush_at) >= self.coalesce_ms as i64
                    {
                        buf.last_flush_at = now;
                        to_send.push(message);
                    } else {
                        buf.kind = Some(kind);
                        buf.text.push_str(&text);
                        if buf.text.len() >= self.early_flush_bytes {
                            if let Some((k, t)) = Self::take_flush_payload(buf, now) {
                                to_send.push(json!({
                                    "id": id,
                                    "kind": "event",
                                    "event": { "type": k.as_str(), "text": t },
                                }));
                            }
                        } else if buf.pending_due_at.is_none() {
                            buf.pending_due_at =
                                Some(buf.last_flush_at.saturating_add(self.coalesce_ms as i64));
                        }
                    }
                }
                for msg in to_send {
                    (self.send)(id, msg);
                }
                return;
            }

            // Structural event: flush buffered text synchronously first.
            let flushed = self.take_buffered(id);
            if let Some(msg) = flushed {
                (self.send)(id, msg);
            }
            (self.send)(id, message);
            return;
        }

        // Final ResponseEnvelope (or non-event frame): flush and remove stream state.
        let flushed = {
            let now = (self.now)();
            self.streams.lock().ok().and_then(|mut map| {
                let mut buf = if message.get("kind").is_none() {
                    map.remove(id)?
                } else {
                    map.get_mut(id).map(|b| StreamBuffer {
                        kind: b.kind.take(),
                        text: std::mem::take(&mut b.text),
                        last_flush_at: now,
                        pending_due_at: None,
                    })?
                };
                Self::take_flush_payload(&mut buf, now).map(|(k, t)| {
                    json!({
                        "id": id,
                        "kind": "event",
                        "event": { "type": k.as_str(), "text": t },
                    })
                })
            })
        };
        if let Some(msg) = flushed {
            (self.send)(id, msg);
        }
        (self.send)(id, message);
    }

    /// Flushes any streams whose trailing coalesce window has elapsed (call on a periodic tick or in tests).
    pub fn flush_due(&self) {
        let now = (self.now)();
        let mut to_send: Vec<(String, Value)> = Vec::new();
        if let Ok(mut map) = self.streams.lock() {
            for (id, buf) in map.iter_mut() {
                if buf.pending_due_at.is_some_and(|due| now >= due) {
                    if let Some((k, t)) = Self::take_flush_payload(buf, now) {
                        to_send.push((
                            id.clone(),
                            json!({
                                "id": id,
                                "kind": "event",
                                "event": { "type": k.as_str(), "text": t },
                            }),
                        ));
                    }
                }
            }
        }
        for (id, msg) in to_send {
            (self.send)(&id, msg);
        }
    }

    fn take_buffered(&self, id: &str) -> Option<Value> {
        let now = (self.now)();
        let mut map = self.streams.lock().ok()?;
        let buf = map.get_mut(id)?;
        Self::take_flush_payload(buf, now).map(|(k, t)| {
            json!({
                "id": id,
                "kind": "event",
                "event": { "type": k.as_str(), "text": t },
            })
        })
    }

    pub fn flush(&self, id: Option<&str>) {
        if let Some(stream_id) = id {
            if let Some(msg) = self.take_buffered(stream_id) {
                (self.send)(stream_id, msg);
            }
            return;
        }
        let now = (self.now)();
        let mut to_send: Vec<(String, Value)> = Vec::new();
        if let Ok(mut map) = self.streams.lock() {
            for (stream_id, buf) in map.iter_mut() {
                if let Some((k, t)) = Self::take_flush_payload(buf, now) {
                    to_send.push((
                        stream_id.clone(),
                        json!({
                            "id": stream_id,
                            "kind": "event",
                            "event": { "type": k.as_str(), "text": t },
                        }),
                    ));
                }
            }
        }
        for (stream_id, msg) in to_send {
            (self.send)(&stream_id, msg);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut map) = self.streams.lock() {
            map.clear();
        }
    }
}
