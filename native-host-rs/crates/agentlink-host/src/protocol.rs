use std::collections::{HashMap, VecDeque};

use agentlink_core::{CHUNK_THRESHOLD_BYTES, MAX_INBOUND_FRAME_BYTES};
use serde_json::{json, Value};

pub const MAX_OUTBOUND_FRAME_BYTES: usize = 960_000;
pub const DRR_QUANTUM_BYTES: usize = 32 * 1024;
pub const LANE0_MAX_RESPONSE_BYTES: usize = 4 * 1024;

pub fn encode_frame(payload: &Value) -> Result<Vec<u8>, String> {
    let json_bytes = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let len = u32::try_from(json_bytes.len())
        .map_err(|_| format!("Outbound frame exceeds u32 length: {}", json_bytes.len()))?;
    let mut buf = Vec::with_capacity(4 + json_bytes.len());
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(&json_bytes);
    Ok(buf)
}

fn json_escaped_utf8_byte_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\u{0008}' | '\u{000C}' | '\n' | '\r' | '\t' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}

pub fn split_outbound_message(id: &str, message: &Value) -> Result<Vec<Value>, String> {
    let serialized = serde_json::to_string(message).map_err(|e| e.to_string())?;
    let single_limit = CHUNK_THRESHOLD_BYTES.min(MAX_OUTBOUND_FRAME_BYTES - 4);
    if serialized.len() <= single_limit {
        return Ok(vec![message.clone()]);
    }

    let template = json!({
        "id": id,
        "kind": "chunk",
        "seq": 999999,
        "total": 999999,
        "chunk": "",
        "isFinal": false,
    });
    let overhead = serde_json::to_string(&template)
        .map_err(|e| e.to_string())?
        .len();
    let max_chunk_bytes = single_limit.saturating_sub(overhead).max(1024);

    let mut parts: Vec<String> = Vec::new();
    let mut start = 0usize;
    let mut acc_bytes = 0usize;

    for (idx, ch) in serialized.char_indices() {
        let escaped_len = json_escaped_utf8_byte_len(ch);
        if acc_bytes + escaped_len > max_chunk_bytes && idx > start {
            parts.push(serialized[start..idx].to_string());
            start = idx;
            acc_bytes = 0;
        }
        acc_bytes += escaped_len;
    }
    if start < serialized.len() {
        parts.push(serialized[start..].to_string());
    }

    let total = parts.len();
    Ok(parts
        .into_iter()
        .enumerate()
        .map(|(seq, chunk)| {
            json!({
                "id": id,
                "kind": "chunk",
                "seq": seq,
                "total": total,
                "chunk": chunk,
                "isFinal": seq + 1 == total,
            })
        })
        .collect())
}

pub struct NativeFrameDecoder {
    buf: Vec<u8>,
    read_offset: usize,
    max_frame_bytes: usize,
}

impl Default for NativeFrameDecoder {
    fn default() -> Self {
        Self::new(MAX_INBOUND_FRAME_BYTES)
    }
}

impl NativeFrameDecoder {
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            buf: Vec::new(),
            read_offset: 0,
            max_frame_bytes,
        }
    }

    pub fn reset(&mut self) {
        self.buf.clear();
        self.read_offset = 0;
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>, String> {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }

        let mut messages = Vec::new();
        while self.buf.len() - self.read_offset >= 4 {
            let hdr = &self.buf[self.read_offset..self.read_offset + 4];
            let len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
            if len > self.max_frame_bytes {
                self.reset();
                return Err(format!(
                    "Inbound frame length {len} exceeds max {}",
                    self.max_frame_bytes
                ));
            }
            if self.buf.len() - self.read_offset < 4 + len {
                break;
            }
            let body_start = self.read_offset + 4;
            let body_end = body_start + len;
            let val: Value = serde_json::from_slice(&self.buf[body_start..body_end])
                .map_err(|e| format!("Invalid JSON frame: {e}"))?;
            messages.push(val);
            self.read_offset = body_end;
        }

        // Compact consumed prefix so memory stays bounded.
        if self.read_offset == self.buf.len() {
            self.buf.clear();
            self.read_offset = 0;
        } else if self.read_offset >= 64 * 1024 && self.read_offset * 2 >= self.buf.len() {
            let tail = self.buf[self.read_offset..].to_vec();
            self.buf = tail;
            self.read_offset = 0;
        }

        Ok(messages)
    }
}

fn is_lane0_control_frame(frame: &Value, encoded_bytes: usize) -> bool {
    let Some(obj) = frame.as_object() else {
        return false;
    };
    if let Some(kind) = obj.get("kind").and_then(Value::as_str) {
        if kind == "chunk" {
            return false;
        }
        if kind == "event" {
            let t = obj
                .get("event")
                .and_then(Value::as_object)
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            return matches!(
                t,
                "run_queued" | "run_started" | "permission_request" | "done" | "error"
            );
        }
    }
    encoded_bytes <= LANE0_MAX_RESPONSE_BYTES
}

pub trait FrameSink: Send {
    /// Writes a single encoded frame. Returns `true` if accepted immediately,
    /// or `false` if backpressured (writer will wait for `on_drain()`).
    fn write_frame(&mut self, frame: &[u8]) -> bool;
}

struct Lane1StreamQueue {
    frames: VecDeque<Vec<u8>>,
    deficit: isize,
}

/// Backpressure-aware Two-Lane Priority + Deficit Round-Robin (DRR) outbound frame writer.
pub struct NativeOutboundWriter<S: FrameSink> {
    sink: S,
    control_queue: VecDeque<Vec<u8>>,
    stream_queues: HashMap<String, Lane1StreamQueue>,
    round_robin_ids: Vec<String>,
    rr_index: usize,
    paused: bool,
    closed: bool,
    quantum_bytes: isize,
    drain_count: u64,
}

impl<S: FrameSink> NativeOutboundWriter<S> {
    pub fn new(sink: S, quantum_bytes: Option<usize>) -> Self {
        Self {
            sink,
            control_queue: VecDeque::new(),
            stream_queues: HashMap::new(),
            round_robin_ids: Vec::new(),
            rr_index: 0,
            paused: false,
            closed: false,
            quantum_bytes: quantum_bytes.unwrap_or(DRR_QUANTUM_BYTES).max(256) as isize,
            drain_count: 0,
        }
    }

    pub fn drain_count(&self) -> u64 {
        self.drain_count
    }

    pub fn sink(&self) -> &S {
        &self.sink
    }

    pub fn sink_mut(&mut self) -> &mut S {
        &mut self.sink
    }

    pub fn has_pending(&self) -> bool {
        !self.control_queue.is_empty() || !self.round_robin_ids.is_empty()
    }

    fn enqueue_lane1(&mut self, id: &str, buf: Vec<u8>) {
        if let Some(q) = self.stream_queues.get_mut(id) {
            q.frames.push_back(buf);
        } else {
            let mut frames = VecDeque::new();
            frames.push_back(buf);
            self.stream_queues
                .insert(id.to_string(), Lane1StreamQueue { frames, deficit: 0 });
            self.round_robin_ids.push(id.to_string());
        }
    }

    pub fn write(&mut self, id: &str, message: &Value) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let frames = split_outbound_message(id, message)?;
        for frame in frames {
            let encoded = encode_frame(&frame)?;
            // Preserve strict per-stream FIFO ordering if this id already has queued Lane 1 frames.
            if is_lane0_control_frame(&frame, encoded.len()) && !self.stream_queues.contains_key(id)
            {
                self.control_queue.push_back(encoded);
            } else {
                self.enqueue_lane1(id, encoded);
            }
        }
        self.pump();
        Ok(())
    }

    pub fn on_drain(&mut self) {
        self.paused = false;
        self.pump();
    }

    fn dequeue_next_frame(&mut self) -> Option<Vec<u8>> {
        if let Some(ctrl) = self.control_queue.pop_front() {
            return Some(ctrl);
        }

        while !self.round_robin_ids.is_empty() {
            if self.rr_index >= self.round_robin_ids.len() {
                self.rr_index = 0;
            }
            let id = self.round_robin_ids[self.rr_index].clone();
            let Some(q) = self.stream_queues.get_mut(&id) else {
                self.round_robin_ids.remove(self.rr_index);
                continue;
            };
            if q.frames.is_empty() {
                self.stream_queues.remove(&id);
                self.round_robin_ids.remove(self.rr_index);
                continue;
            }

            if q.deficit <= 0 {
                q.deficit = if self.round_robin_ids.len() == 1 {
                    self.quantum_bytes
                } else {
                    q.deficit + self.quantum_bytes
                };
                if q.deficit <= 0 {
                    self.rr_index = (self.rr_index + 1) % self.round_robin_ids.len();
                    continue;
                }
            }

            let buf = q.frames.pop_front()?;
            q.deficit -= buf.len() as isize;

            if q.frames.is_empty() {
                self.stream_queues.remove(&id);
                self.round_robin_ids.remove(self.rr_index);
            } else if q.deficit <= 0 || q.deficit < q.frames[0].len() as isize {
                self.rr_index = (self.rr_index + 1) % self.round_robin_ids.len();
            }
            return Some(buf);
        }

        None
    }

    fn pump(&mut self) {
        if self.paused || self.closed {
            return;
        }
        while !self.closed {
            let Some(buf) = self.dequeue_next_frame() else {
                break;
            };
            if !self.sink.write_frame(&buf) {
                self.drain_count += 1;
                self.paused = true;
                return;
            }
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.control_queue.clear();
        self.stream_queues.clear();
        self.round_robin_ids.clear();
        self.rr_index = 0;
    }
}

pub struct StdioSink<W: std::io::Write + Send>(pub W);

impl<W: std::io::Write + Send> FrameSink for StdioSink<W> {
    fn write_frame(&mut self, frame: &[u8]) -> bool {
        let _ = self.0.write_all(frame);
        let _ = self.0.flush();
        true
    }
}

pub fn write_native_message<W: std::io::Write>(
    writer: &mut W,
    id: &str,
    message: &Value,
) -> Result<(), String> {
    let frames = split_outbound_message(id, message)?;
    for frame in frames {
        let encoded = encode_frame(&frame)?;
        writer.write_all(&encoded).map_err(|e| e.to_string())?;
    }
    writer.flush().map_err(|e| e.to_string())?;
    Ok(())
}
