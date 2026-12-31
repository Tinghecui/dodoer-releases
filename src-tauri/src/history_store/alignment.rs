use super::{write_line, MessageTurn, TimestampSource};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};

/// Every field except the positional `id` takes part, so a turn that later
/// gains a tool result, an image, usage or a completion time no longer matches
/// its stored copy and is kept as a new version instead of being dropped.
/// Synthesized clocks say nothing about a turn, so they are left out.
pub(super) fn fingerprint(turn: &MessageTurn, source: TimestampSource) -> io::Result<[u8; 32]> {
    let mut value = serde_json::to_value(turn)?;
    let fields = value
        .as_object_mut()
        .ok_or_else(|| io::Error::other("turn is not a JSON object"))?;
    fields.remove("id");
    if let TimestampSource::Synthesized = source {
        fields.remove("timestamp");
        fields.remove("completed_at");
    }
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, &value)?;
    Ok(digest.finalize().into())
}

#[derive(Clone)]
pub(super) struct History {
    timestamps: TimestampSource,
    prints: Vec<[u8; 32]>,
    /// Whether each stored turn counts as a message (`message_turn_count`).
    messages: Vec<bool>,
}

/// What one save did: how many unmatched stored turns count as messages, and
/// the stored position of every source turn in source order, and which source
/// turns were written (their positions in the source, in order).
pub(super) struct Appended {
    pub(super) kept_messages: usize,
    pub(super) order: Vec<usize>,
    pub(super) written: Vec<usize>,
}

impl History {
    pub(super) fn new(timestamps: TimestampSource) -> Self {
        Self {
            timestamps,
            prints: Vec::new(),
            messages: Vec::new(),
        }
    }

    pub(super) fn record(&mut self, turn: &MessageTurn) -> io::Result<()> {
        self.prints.push(fingerprint(turn, self.timestamps)?);
        self.messages
            .push(crate::parsers::message_turn_count(std::slice::from_ref(turn)) == 1);
        Ok(())
    }

    pub(super) fn len(&self) -> usize {
        self.prints.len()
    }

    /// Writes the source turns that match no stored turn. Matching walks
    /// `order`, the stored positions of the previous source in its own order
    /// (all stored turns when unknown), and only moves forward, so a repeated
    /// message after a later match is new, while a source whose middle turn
    /// was rewritten matches its own earlier save again.
    pub(super) fn append(
        &self,
        writer: &mut impl Write,
        turns: &[MessageTurn],
        order: Option<&[usize]>,
    ) -> io::Result<Appended> {
        let all: Vec<usize>;
        let order = match order {
            Some(order) => order,
            None => {
                all = (0..self.len()).collect();
                &all
            }
        };
        let mut positions: HashMap<[u8; 32], VecDeque<usize>> = HashMap::new();
        let mut seen = vec![false; self.len()];
        for (index, &stored) in order.iter().enumerate() {
            // A stored turn listed twice could be matched twice.
            if seen.get(stored).copied().unwrap_or(false) {
                return Err(super::invalid("source order repeats a stored turn"));
            }
            if let Some(flag) = seen.get_mut(stored) {
                *flag = true;
            }
            let print = self
                .prints
                .get(stored)
                .ok_or_else(|| super::invalid("source order points past the stored turns"))?;
            positions.entry(*print).or_default().push_back(index);
        }
        let mut previous: Option<usize> = None;
        let mut in_new_run = false;
        let mut next = self.len();
        let mut result = Appended {
            kept_messages: 0,
            order: Vec::with_capacity(turns.len()),
            written: Vec::new(),
        };
        for (position, turn) in turns.iter().enumerate() {
            let index = positions
                .get_mut(&fingerprint(turn, self.timestamps)?)
                .and_then(|queue| {
                    while queue
                        .front()
                        .is_some_and(|&p| previous.is_some_and(|q| p <= q))
                    {
                        queue.pop_front();
                    }
                    queue.pop_front()
                });
            if let Some(index) = index {
                previous = Some(index);
                in_new_run = false;
                result.order.push(order[index]);
                continue;
            }
            let last = previous.map(|index| order[index]);
            if !in_new_run && self.len() > 0 && last != Some(self.len() - 1) {
                write_line(
                    writer,
                    &serde_json::json!({"segment":{"reason":"source_rewritten","time":chrono::Utc::now()}}),
                )?;
            }
            write_line(writer, turn)?;
            result.written.push(position);
            in_new_run = true;
            result.order.push(next);
            next += 1;
        }
        let mut kept = self.messages.clone();
        for &stored in &result.order {
            if let Some(flag) = kept.get_mut(stored) {
                *flag = false;
            }
        }
        result.kept_messages = kept.into_iter().filter(|&message| message).count();
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ContentBlock;

    #[test]
    fn changing_parser_timestamp_only_matches_in_synthesized_mode() {
        let stored: MessageTurn = serde_json::from_value(serde_json::json!({
            "id": "old", "role": "assistant", "timestamp": "2025-01-01T00:00:00Z",
            "blocks": [{"type":"text", "text":"hello"}]
        }))
        .unwrap();
        let mut reparsed = stored.clone();
        reparsed.id = "new".into();
        reparsed.timestamp += chrono::Duration::minutes(1);
        for (source, expect_duplicate) in [
            (TimestampSource::Recorded, false),
            (TimestampSource::Synthesized, true),
        ] {
            let mut history = History::new(source);
            history.record(&stored).unwrap();
            let mut appended = Vec::new();
            history
                .append(&mut appended, std::slice::from_ref(&reparsed), None)
                .unwrap();
            assert_eq!(appended.is_empty(), expect_duplicate);
        }
    }

    fn turn(text: &str) -> MessageTurn {
        serde_json::from_value(serde_json::json!({
            "id": "t", "role": "user", "timestamp": "2025-01-01T00:00:00Z",
            "blocks": [{"type":"text", "text": text}]
        }))
        .unwrap()
    }

    fn appended(stored: &[MessageTurn], source: &[MessageTurn]) -> Vec<MessageTurn> {
        let mut history = History::new(TimestampSource::Synthesized);
        for turn in stored {
            history.record(turn).unwrap();
        }
        let mut out = Vec::new();
        history.append(&mut out, source, None).unwrap();
        String::from_utf8(out)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    #[test]
    fn repeated_text_after_a_later_match_is_new() {
        let (a, b) = (turn("A"), turn("B"));
        let new = appended(&[a.clone(), b.clone()], &[b, a]);
        assert_eq!(new.len(), 1);
        assert_eq!(
            serde_json::to_value(&new[0]).unwrap()["blocks"][0]["text"],
            "A"
        );
    }

    #[test]
    fn same_text_with_more_content_is_kept() {
        let stored = turn("A");
        let mut finished = stored.clone();
        finished.blocks.push(ContentBlock::ToolResult {
            tool_use_id: Some("call".into()),
            output_preview: Some("done".into()),
            is_error: false,
            agent_stats: None,
            images: Vec::new(),
            exit_code: None,
        });
        assert_eq!(
            appended(std::slice::from_ref(&stored), &[finished]).len(),
            1
        );
        let mut used = stored.clone();
        used.completed_at = Some(used.timestamp);
        let mut history = History::new(TimestampSource::Recorded);
        history.record(&stored).unwrap();
        let mut out = Vec::new();
        assert_eq!(history.append(&mut out, &[used], None).unwrap().order, [1]);
    }

    #[test]
    fn repeated_source_order_entry_is_rejected() {
        let a = turn("A");
        let mut history = History::new(TimestampSource::Synthesized);
        history.record(&a).unwrap();
        let mut out = Vec::new();
        let error = history
            .append(&mut out, &[a.clone(), a], Some(&[0, 0][..]))
            .err()
            .unwrap();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(out.is_empty());
    }

    #[test]
    fn rewritten_middle_turn_is_stable_on_repeated_saves() {
        let (a, b, c, x) = (turn("A"), turn("B"), turn("C"), turn("X"));
        let mut history = History::new(TimestampSource::Synthesized);
        for turn in [&a, &b, &c] {
            history.record(turn).unwrap();
        }
        let source = [a, x.clone(), c];
        let mut out = Vec::new();
        let first = history.append(&mut out, &source, None).unwrap();
        assert_eq!(first.order, [0, 3, 2]);
        history.record(&x).unwrap();
        let mut out = Vec::new();
        let again = history
            .append(&mut out, &source, Some(first.order.as_slice()))
            .unwrap();
        assert!(out.is_empty());
        assert_eq!(again.order, [0, 3, 2]);
    }

    #[test]
    fn an_unmatched_failure_line_is_not_kept_as_a_message() {
        let (a, b) = (turn("A"), turn("B"));
        let mut failed = turn("failed");
        failed.role = crate::models::TurnRole::System;
        failed.blocks = vec![ContentBlock::TurnError {
            message: "failed".into(),
            kind: None,
        }];
        let mut history = History::new(TimestampSource::Synthesized);
        for turn in [&a, &failed, &b] {
            history.record(turn).unwrap();
        }
        let mut out = Vec::new();
        let source = [a.clone(), b.clone()];
        assert_eq!(
            history
                .append(&mut out, &source, None)
                .unwrap()
                .kept_messages,
            0
        );
        let mut out = Vec::new();
        assert_eq!(
            history.append(&mut out, &[b], None).unwrap().kept_messages,
            1
        );
    }
}
