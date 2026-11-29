//! The pure half of auto-resume: which turn failures are temporary, how long
//! to wait before the next "continue", and when to give up. No I/O; time is
//! passed in as epoch milliseconds so the tests drive it.
//!
//! What a failure looks like on the wire. Both adapters put a turn's terminal
//! failure on the prompt response as an AIR `sessionFailure` record (see
//! `connection::response_session_failure`). The record carries no error kind,
//! only `category` and `actions`, which each adapter fills from its own kind
//! table (claude-agent-acp `AIR_FAILURE_POLICY`, codex-acp
//! `SESSION_FAILURE_POLICY`):
//!
//! | kind                          | category     | actions                 | here      |
//! | ----------------------------- | ------------ | ----------------------- | --------- |
//! | overloaded, provider_error    | `service`    | `retry`                 | by title  |
//! | rate_limited                  | `limit`      | `retry`                 | temporary |
//! | transport_lost (codex)        | `connection` | `retry`, `new_session`  | temporary |
//! | transport_lost (claude)       | `connection` | `new_session`           | no        |
//! | internal_error                | `service`    | `retry`, `new_session`  | no        |
//! | access_denied (claude)        | `service`    | `retry`                 | by title  |
//! | auth_required                 | `access`     | `login`                 | no        |
//! | quota / budget / context      | `limit`      | none or `new_session`   | no        |
//! | bad_request, policy_denied    | `request`    | none                    | no        |
//! | advisory                      | `unknown`    | none                    | no        |
//!
//! A 5xx (claude's `server_error`, also a 503 the CLI was told not to retry),
//! an overloaded or rate-limited answer, and a request that got no response
//! all end as the first three rows; codex reports a 5xx it gave up on as a
//! lost response stream (row three). claude's `access_denied` (an account that
//! must be verified, cloud credentials to refresh) shares row one, and codex
//! files some odd kinds (`sandboxError`, `other`) as `provider_error`, so in
//! `service` a title that names something only a person can fix makes the
//! row "not temporary". `limit` with `retry` and `connection` with `retry`
//! are only ever a rate limit and a lost connection, so their wording ("429
//! rate limit exceeded for this API key") does not stop them; only words
//! for a bill or a spent quota do, in case an adapter files an exhausted
//! quota (OpenAI's is a 429) as a rate limit. A quota that names a short
//! refill ("per-minute quota exceeded, retry in 30 seconds") is a rate limit
//! and does not stop it. A lost connection that asks for a new sign-in or
//! fresh credentials stops too, and so does one that names a fault in the
//! request itself ("model does not exist", "invalid request", a policy
//! refusal), and so does any sign-in wording in `service`
//! ("Your session has expired"), and so does a `service` failure that asks
//! to switch provider or start a new thread (codex's explanation of
//! reasoning another provider encrypted). A permanent status stops any row,
//! and so does its reason phrase alone in `service` or `connection` ("Bad
//! Request"). A
//! `service` failure goes on only when its text names a cause that passes by
//! itself (an overload, a 5xx given as the status, not a request id's
//! digits, a timeout, a dropped connection), so one with
//! no text, or text that names nothing ("Provider returned error"), is not
//! temporary. "Insufficient" alone stops nothing: "503 Insufficient
//! capacity" is an overload, "insufficient funds" a bill. When unsure, the
//! answer is no: a message sent again and again at a login or billing
//! problem costs quota and helps nothing.

use std::collections::HashMap;
use std::time::Duration;

use crate::acp::manager::auto_resume_send::SendGate;
use crate::acp::types::SessionFailureRecord;

/// Whether a terminal turn failure is worth a "continue" later.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// 5xx, overloaded, rate limited, no response: likely gone in a while.
    Temporary,
    /// Anything else, including everything not understood.
    Other,
}

/// Words in a failure's title or details that point at a fix only a person
/// can make. Matched case-insensitively.
const NEEDS_A_PERSON: &[&str] = &[
    "credential",
    "verif",
    "login",
    "log in",
    "sign in",
    "unauthori",
    "authenticat",
    "forbidden",
    // "Access denied" with no status: a refusal the agent files as a
    // retryable service error.
    "denied",
    "permission",
    "billing",
    "payment",
    "credit",
    "quota",
    // Not "insufficient" alone: "503 Insufficient capacity" is an overload.
    "insufficient funds",
    "insufficient_funds",
    "insufficient balance",
    "insufficient_balance",
    "usage limit",
    "upgrade",
    "api key",
    "api_key",
    "not allowed",
    "no access",
    "does not have access",
    "sandbox",
    // codex-acp's explanation of `invalid_encrypted_content`
    // (`service_error::INVALID_ENCRYPTED_CONTENT_MESSAGE`), and the provider
    // error under it: earlier turns' reasoning only the previous provider or
    // account can read, so every retry in this thread fails the same way.
    "encrypted",
    "switch back",
    "previous provider",
    "new thread",
    "new conversation",
    "invalid token",
];

/// The part of a failure's words that names the request itself as the
/// fault: a model that does not exist, a prompt too long, a policy refusal.
/// Every retry sends the same request, so these stop any row, a lost
/// connection too ("stream disconnected: model does not exist").
const REQUEST_FAULTS: &[&str] = &[
    "not found",
    "not_found",
    "does not exist",
    // codex-acp keeps only the provider's message of a 400 it files as
    // `other` → `provider_error`: "The model is not supported with this
    // account." has no status left to read.
    "not supported",
    "unsupported",
    "deprecated",
    "context window",
    "context length",
    // Not "too long" alone: "upstream took too long to respond" is a timeout.
    "prompt is too long",
    "input is too long",
    "message is too long",
    "request is too long",
    "too many tokens",
    // Not "refus": that also reads "connection refused", which is temporary.
    "refusal",
    "policy",
    // Not "invalid" alone: "502 Bad Gateway: invalid response from upstream"
    // is a gateway error.
    "invalid_request",
    "invalid request",
    "invalid model",
    "invalid_model",
    "invalid argument",
    "invalid parameter",
    "invalid_parameter",
    "invalid value",
];

/// Client-error statuses that a retry cannot fix (408 and 429 are left out:
/// a timeout and a rate limit are temporary).
const PERMANENT_STATUSES: &[&str] = &["400", "401", "402", "403", "404", "413", "422"];

/// Words a response status is written after: "API Error: 403", "HTTP 401",
/// "status 400", "status code 422".
const STATUS_LEADS: &[&str] = &["error", "http", "status", "code", "status_code"];

/// Words a permanent status's own reason phrase starts with: "401
/// Unauthorized", "404 Not Found", "413 Payload Too Large".
const STATUS_REASONS: &[&str] = &[
    "bad",
    "unauthorized",
    "payment",
    "forbidden",
    "not",
    "payload",
    "request",
    "content",
    "unprocessable",
];

/// The part of [`NEEDS_A_PERSON`] that still stops a `limit` or
/// `connection` failure: an unpaid bill or a plan to change, which waiting
/// does not fix.
const ACCOUNT_BILL: &[&str] = &[
    "billing",
    "payment",
    "credit",
    "insufficient funds",
    "insufficient_funds",
    "insufficient balance",
    "insufficient_balance",
    "upgrade",
];

/// A permanent status's reason phrase on its own, the number dropped:
/// codex-acp keeps only "Bad Request" of a 400 it files as
/// `provider_error`.
const PERMANENT_REASONS: &[&str] = &[
    "bad request",
    "bad_request",
    "unprocessable",
    "payload too large",
    "request entity too large",
    "not acceptable",
];

/// Words of a cause that passes by itself: an overload, a 5xx, a timeout, a
/// dropped connection. A `service` failure must name one to be continued;
/// one that names none ("Provider returned error") is not understood, and
/// the answer is then no.
const PASSES_BY_ITSELF: &[&str] = &[
    "overload",
    "capacity",
    "unavailable",
    "busy",
    "server error",
    "server_error",
    "internal error",
    "bad gateway",
    "gateway",
    "upstream",
    "timed out",
    "timeout",
    "time out",
    "took too long",
    "rate limit",
    "rate_limit",
    "too many requests",
    "connection",
    "connect error",
    "network",
    "disconnected",
    "stream",
    "reset",
    "eof",
    "temporar",
    "try again",
];

/// A spent quota: stops a `limit` or `connection` failure unless the text
/// names a short refill (see [`names_a_short_refill`]). "usage limit" is a
/// plan's allowance that comes back in hours, so it always stops.
const ACCOUNT_QUOTA: &[&str] = &["quota"];
const ACCOUNT_ALLOWANCE: &[&str] = &["usage limit"];

/// A lost connection that only a new sign-in or fresh credentials bring
/// back. Not "permission": "permission to reach the upstream was lost" is a
/// network drop.
const NEEDS_SIGN_IN: &[&str] = &[
    "credential",
    "sign in",
    "sign-in",
    "signin",
    "log in",
    "log-in",
    "login",
    "authenticat",
    "unauthori",
    "token expired",
    "token has expired",
    "expired token",
    "session expired",
    "session has expired",
    "refresh token",
    "refresh your token",
];

/// Window words of a quota that refills by itself within minutes.
const REFILL_WINDOWS: &[&str] = &["per minute", "per-minute", "per second", "per-second"];

/// Units of a short wait: "retry in 30 seconds", "try again in 2 min".
const SHORT_UNITS: &[&str] = &[
    "ms", "s", "sec", "secs", "second", "seconds", "m", "min", "mins", "minute", "minutes",
];

/// Whether `text` says the quota comes back by itself shortly: a per-minute
/// or per-second window, or a retry after a number of seconds or minutes.
fn names_a_short_refill(text: &str) -> bool {
    let lower = text.to_lowercase();
    if REFILL_WINDOWS.iter().any(|w| lower.contains(w)) {
        return true;
    }
    // A dot inside a token is a decimal point ("1.5s"); one at either end is
    // punctuation ("retry in 30 seconds.").
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '.')
        .map(|t| t.trim_matches('.'))
        .filter(|t| !t.is_empty())
        .collect();
    tokens.windows(2).enumerate().any(|(i, pair)| {
        let leads = matches!(pair, ["retry", "in" | "after"] | ["again", "in"]);
        leads
            && tokens.get(i + 2).is_some_and(|wait| {
                let digits = wait.trim_end_matches(|c: char| c.is_ascii_alphabetic());
                let unit = &wait[digits.len()..];
                !digits.is_empty()
                    && digits.chars().all(|c| c.is_ascii_digit() || c == '.')
                    && if unit.is_empty() {
                        tokens.get(i + 3).is_some_and(|u| SHORT_UNITS.contains(u))
                    } else {
                        SHORT_UNITS.contains(&unit)
                    }
            })
    })
}

/// Whether a `limit` or `connection` failure's text names a fix only a
/// person can make: a bill, a spent quota with no short refill, or, for a
/// lost connection, a sign-in or a fault in the request itself.
fn names_an_account_fix(text: &str, lost_connection: bool) -> bool {
    let lower = text.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    has(ACCOUNT_BILL)
        || has(ACCOUNT_ALLOWANCE)
        || (has(ACCOUNT_QUOTA) && !names_a_short_refill(&lower))
        || (lost_connection
            && (has(NEEDS_SIGN_IN) || has(REQUEST_FAULTS) || has(PERMANENT_REASONS)))
        || lower.lines().any(names_a_permanent_status)
}

/// Whether `text` names a fix only a person can make. No text at all names
/// nothing: an overload and an access refusal can then not be told apart.
fn names_a_person_fix(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.trim().is_empty() {
        return true;
    }
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    has(NEEDS_A_PERSON)
        || has(REQUEST_FAULTS)
        || has(NEEDS_SIGN_IN)
        || has(PERMANENT_REASONS)
        || lower.lines().any(names_a_permanent_status)
}

/// Whether `text` names a cause that passes by itself: one of
/// [`PASSES_BY_ITSELF`], or a 5xx given as the response's status ("API
/// Error: 500", "503"), not one inside a request id.
fn names_a_passing_cause(text: &str) -> bool {
    let lower = text.to_lowercase();
    let is_5xx =
        |t: &str| t.len() == 3 && t.starts_with('5') && t.chars().all(|c| c.is_ascii_digit());
    PASSES_BY_ITSELF.iter().any(|word| lower.contains(word))
        || lower
            .lines()
            .any(|line| names_a_status(line, is_5xx, SERVER_STATUS_REASONS))
}

/// Words a 5xx's own reason phrase starts with: "500 Internal Server
/// Error", "502 Bad Gateway", "503 Service Unavailable".
const SERVER_STATUS_REASONS: &[&str] = &["internal", "bad", "service", "gateway", "server"];

/// Whether `line` gives a permanent status as the response's own. Not a
/// digit run inside a request id, nor a wait such as "429 Too Many
/// Requests, retry in 400 ms".
fn names_a_permanent_status(line: &str) -> bool {
    names_a_status(line, |t| PERMANENT_STATUSES.contains(&t), STATUS_REASONS)
}

/// Whether `line` gives a status `is_status` accepts as the response's
/// own: a whole token that opens the line, follows a status word or is
/// followed by one of its `reasons`.
fn names_a_status(line: &str, is_status: impl Fn(&str) -> bool, reasons: &[&str]) -> bool {
    let tokens: Vec<&str> = line
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|t| !t.is_empty())
        .collect();
    tokens.iter().enumerate().any(|(i, token)| {
        is_status(token)
            && (i == 0
                || STATUS_LEADS.contains(&tokens[i - 1])
                || tokens.get(i + 1).is_some_and(|next| reasons.contains(next)))
    })
}

/// Sort a terminal failure record. Only `severity: "error"` records that are
/// still live count; a warning is a retry the agent is still running.
pub fn classify(record: &SessionFailureRecord) -> FailureKind {
    if record.severity != "error" || record.resolved {
        return FailureKind::Other;
    }
    let actions: Vec<&str> = record.actions.iter().map(String::as_str).collect();
    // `service` also carries failures only a person can fix, so all their
    // words count; the other two only a bill, a spent quota or a sign-in.
    let text = format!(
        "{}\n{}",
        record.title,
        record.details.as_deref().unwrap_or("")
    );
    let needs_a_person = match record.category.as_str() {
        "service" if actions == ["retry"] => {
            names_a_person_fix(&text) || !names_a_passing_cause(&text)
        }
        "limit" if actions == ["retry"] => names_an_account_fix(&text, false),
        "connection" if actions.contains(&"retry") && !actions.contains(&"login") => {
            names_an_account_fix(&text, true)
        }
        _ => return FailureKind::Other,
    };
    if needs_a_person {
        return FailureKind::Other;
    }
    FailureKind::Temporary
}

/// How hard to try: the wait doubles from `initial_delay` up to `max_delay`,
/// at most `max_attempts` resumes, and none that would go out later than
/// `max_total` after the first failure of the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    pub max_attempts: u32,
    pub max_total: Duration,
    pub initial_delay: Duration,
    pub max_delay: Duration,
}

impl Policy {
    /// The wait before resume number `attempt` (1-based).
    pub fn delay_for(&self, attempt: u32) -> Duration {
        let doublings = attempt.saturating_sub(1).min(31);
        let delay = self
            .initial_delay
            .checked_mul(1u32 << doublings)
            .unwrap_or(self.max_delay);
        delay.min(self.max_delay)
    }
}

/// A resume waiting for its time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pending {
    /// Tells this resume apart from any other, so a send can check it was
    /// not cancelled while it waited its turn.
    pub id: u64,
    /// 1-based: the n-th resume of this run of failures.
    pub attempt: u32,
    pub max_attempts: u32,
    pub delay_ms: u64,
    pub due_at_ms: u64,
    /// The run's time cap: a resume that could not go out by then (the
    /// machine slept through its time) is not sent at all.
    pub deadline_ms: u64,
    /// `SessionState::turns_completed` right after the failed turn ended:
    /// any other turn since (the user's, or one the agent started) changes
    /// it, and the resume is then not sent.
    pub turns_completed: u64,
    /// The failure it answers, as the adapter worded it.
    pub failure_title: String,
}

/// What to do now that a turn has ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Send a "continue" when `Pending::due_at_ms` comes.
    Schedule(Pending),
    /// Temporary again, but the attempt or time cap is reached: stop here and
    /// leave the failure as the agent reported it.
    Exhausted { attempts: u32 },
    /// As [`Decision::Nothing`], and the run had a resume not sent yet (a
    /// turn the agent started itself ended): that wait is over too.
    Dropped(Pending),
    /// The turn did not end on a temporary failure; any earlier run of
    /// failures is over.
    Nothing,
}

/// One connection's run of temporary failures.
#[derive(Debug, Clone, Default)]
struct Episode {
    /// Resumes already scheduled in this run.
    attempts: u32,
    /// When the first failure of the run ended its turn.
    started_at_ms: Option<u64>,
    /// The latest terminal failure of the current turn.
    failure: Option<SessionFailureRecord>,
    pending: Option<Pending>,
    /// Taken off the wait list by [`Tracker::take_due`], not settled yet.
    firing: Option<Firing>,
    /// The client message id of the resume this run sent last: only its
    /// echo is this tracker's own; any other id is the user's.
    own_message_id: Option<String>,
}

/// A resume taken for sending. Its gate settles whether it went out or was
/// stopped, so a stop never has to wait for the send.
#[derive(Debug, Clone)]
struct Firing {
    pending: Pending,
    gate: SendGate,
    /// [`Tracker::claim_send`] passed: the send is under way.
    claimed: bool,
}

impl Episode {
    /// Stop whatever resume this run has not sent. `None` when there is
    /// none, or the one taken has already gone out.
    fn stop_unsent(&mut self) -> Option<Pending> {
        if let Some(p) = self.pending.take() {
            return Some(p);
        }
        let firing = self.firing.as_ref()?;
        firing.gate.stop().then(|| firing.pending.clone())
    }
}

/// Whether a due resume may go out now; see [`Tracker::claim_send`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    /// Send it, through this gate, by this time cap (the lower of the one
    /// set when the wait began and the one the settings give now).
    Go(SendGate, u64),
    /// Cancelled, or its run ended, since it was taken: send nothing.
    Gone,
    /// Past the run's attempt or time cap, as the settings stand now: the
    /// run is over after `attempts` resumes.
    Expired { attempts: u32 },
}

/// Every connection's run of failures. A run starts at the first temporary
/// failure and ends when a turn ends any other way, the user steps in, or a
/// cap is reached.
#[derive(Debug, Default)]
pub struct Tracker {
    episodes: HashMap<String, Episode>,
    next_id: u64,
    /// Per connection, the highest revision taken for each failure id: the
    /// same strict rule `SessionState` keeps its failure table by, so a
    /// replayed older revision never stands in for a newer one.
    revisions: HashMap<String, HashMap<String, u64>>,
    /// Connections whose run was dropped because events were missed: no new
    /// run starts on them (from zero tries, the caps no longer known) until
    /// the user sends a message of their own. Each keeps the id of the last
    /// resume its run sent, so that resume's echo, still unread, is not
    /// taken for the user's message.
    halted: HashMap<String, Option<String>>,
    /// Per connection, its count of ended turns when auto-resume was last
    /// switched off: a turn counted in it ended while off, and its end, if
    /// read only after switching on again, brings no resume.
    switched_off_at: HashMap<String, u64>,
}

impl Tracker {
    /// A failure record arrived for `conn`'s current turn.
    /// Only a revision higher than any taken before for its id counts
    /// (warnings included, as the connection's table counts them); a newer
    /// warning for the id clears the failure it supersedes.
    pub fn note_failure(&mut self, conn: &str, record: &SessionFailureRecord) {
        let seen = self
            .revisions
            .entry(conn.to_string())
            .or_default()
            .entry(record.id.clone())
            .or_insert(0);
        if record.revision <= *seen {
            return;
        }
        *seen = record.revision;
        let current = &mut self.episodes.entry(conn.to_string()).or_default().failure;
        if record.severity == "error" {
            *current = Some(record.clone());
        } else if current.as_ref().is_some_and(|f| f.id == record.id) {
            *current = None;
        }
    }

    /// The connection is gone: forget its run and its revision watermarks.
    pub fn forget(&mut self, conn: &str) -> Option<Pending> {
        self.revisions.remove(conn);
        self.halted.remove(conn);
        self.switched_off_at.remove(conn);
        self.stop(conn)
    }

    /// A turn started that this tracker sent itself: the run goes on, the
    /// last turn's failure is spent.
    /// Returns the attempt number of the resume that started.
    pub fn resume_started(&mut self, conn: &str) -> Option<u32> {
        let ep = self.episodes.get_mut(conn)?;
        ep.failure = None;
        ep.firing.take().map(|f| f.pending.attempt)
    }

    /// Whether `message_id` is the resume this tracker sent on `conn`,
    /// matched in full: a user's own id may share the prefix.
    pub fn is_own_message(&self, conn: &str, message_id: &str) -> bool {
        let own = match self.halted.get(conn) {
            Some(halted) => halted.as_deref(),
            None => self
                .episodes
                .get(conn)
                .and_then(|ep| ep.own_message_id.as_deref()),
        };
        own == Some(message_id)
    }

    /// End `conn`'s run on a turn that brings no resume: [`Decision::Dropped`]
    /// when a resume still waited, else [`Decision::Nothing`].
    fn end_run(&mut self, conn: &str) -> Decision {
        match self.stop(conn) {
            Some(p) => Decision::Dropped(p),
            None => Decision::Nothing,
        }
    }

    /// `conn`'s turn ended. `policy` is `None` when auto-resume is off.
    /// `turns_completed` is the connection's count of ended turns with this
    /// one included: the resume goes out only if it has not moved since.
    pub fn turn_ended(
        &mut self,
        conn: &str,
        policy: Option<&Policy>,
        now_ms: u64,
        turns_completed: u64,
    ) -> Decision {
        self.turn_ended_at(conn, policy, now_ms, now_ms, turns_completed)
    }

    /// As [`Tracker::turn_ended`], for a turn that ended at `ended_at_ms`
    /// and is read only `now_ms` (the machine may have slept in between):
    /// the run's time cap counts from the turn end, never from the read.
    pub fn turn_ended_at(
        &mut self,
        conn: &str,
        policy: Option<&Policy>,
        ended_at_ms: u64,
        now_ms: u64,
        turns_completed: u64,
    ) -> Decision {
        let ended_while_off = self
            .switched_off_at
            .get(conn)
            .is_some_and(|&off| turns_completed <= off);
        if self.halted.contains_key(conn) || ended_while_off {
            return self.end_run(conn);
        }
        let Some(ep) = self.episodes.get_mut(conn) else {
            return Decision::Nothing;
        };
        let failure = ep.failure.take();
        let (Some(policy), Some(failure)) = (policy, failure) else {
            return self.end_run(conn);
        };
        if classify(&failure) != FailureKind::Temporary {
            return self.end_run(conn);
        }
        let started_at_ms = *ep.started_at_ms.get_or_insert(ended_at_ms.min(now_ms));
        let attempt = ep.attempts + 1;
        let delay_ms = policy.delay_for(attempt).as_millis() as u64;
        let due_at_ms = now_ms.saturating_add(delay_ms);
        let deadline_ms = started_at_ms.saturating_add(policy.max_total.as_millis() as u64);
        if attempt > policy.max_attempts || due_at_ms > deadline_ms {
            let attempts = ep.attempts;
            self.episodes.remove(conn);
            return Decision::Exhausted { attempts };
        }
        ep.attempts = attempt;
        self.next_id += 1;
        let pending = Pending {
            id: self.next_id,
            attempt,
            max_attempts: policy.max_attempts,
            delay_ms,
            due_at_ms,
            deadline_ms,
            turns_completed,
            failure_title: failure.title.clone(),
        };
        ep.pending = Some(pending.clone());
        Decision::Schedule(pending)
    }

    /// The user sent a message of their own, or stopped the wait: the run is
    /// over. Returns the resume that will no longer go out, if one waited or
    /// was taken and not sent yet.
    pub fn stop(&mut self, conn: &str) -> Option<Pending> {
        self.episodes.remove(conn)?.stop_unsent()
    }

    /// The user sent a message of their own: as [`Tracker::stop`], and a
    /// connection halted by missed events may start a new run again.
    pub fn user_message(&mut self, conn: &str) -> Option<Pending> {
        self.halted.remove(conn);
        self.stop(conn)
    }

    /// As [`Tracker::stop`], but only while resume `id` is still the one this
    /// run waits on or is sending: a send that finishes late must not end a
    /// newer wait on the same connection.
    pub fn stop_if(&mut self, conn: &str, id: u64) -> Option<Pending> {
        let ep = self.episodes.get(conn)?;
        let current = ep
            .pending
            .as_ref()
            .map(|p| p.id)
            .or(ep.firing.as_ref().map(|f| f.pending.id));
        if current != Some(id) {
            return None;
        }
        self.stop(conn)
    }

    /// The user pressed cancel: the waiting (or taken, unsent) resume and
    /// its run end. With none left to stop, e.g. a cancel that arrives just
    /// after the resume went out, the run and its counts stay as they are.
    pub fn cancel(&mut self, conn: &str) -> Option<Pending> {
        let stopped = self.episodes.get_mut(conn)?.stop_unsent()?;
        self.episodes.remove(conn);
        Some(stopped)
    }

    /// Auto-resume was switched off: every run is over. Returns the
    /// connections whose resume will no longer go out.
    pub fn stop_all(&mut self) -> Vec<String> {
        self.stop_all_unsent()
    }

    /// Switched off in the settings: as [`Tracker::stop_all`], and each
    /// connection's turns ended by then (`ended`: its count of ended turns)
    /// bring no resume, even if their end is read after switching on again.
    pub fn switched_off(&mut self, ended: Vec<(String, u64)>) -> Vec<String> {
        self.switched_off_at.extend(ended);
        self.stop_all_unsent()
    }

    /// Events were missed: any run's tries, start time or failure may be
    /// stale. As [`Tracker::stop_all`], and every connection that had a run
    /// stays stopped until [`Tracker::user_message`] or [`Tracker::forget`].
    pub fn halt_all(&mut self) -> Vec<String> {
        for (conn, ep) in &self.episodes {
            let kept = self.halted.entry(conn.clone()).or_default();
            if ep.own_message_id.is_some() {
                kept.clone_from(&ep.own_message_id);
            }
        }
        self.stop_all_unsent()
    }

    /// The settings were saved, still on, as `policy`: every resume not sent
    /// yet, waiting or taken (even mid-send), that the caps no longer allow
    /// ends now with its run, as [`Tracker::claim_send`] would end it. One
    /// taken that the caps still allow gets the new time cap on its gate, so
    /// a send waiting for its prompt lock or channel room stops when that
    /// passes, not the old one.
    /// Returns those connections, each with the resumes its run had sent.
    pub fn tighten(&mut self, policy: &Policy, now_ms: u64) -> Vec<(String, u32)> {
        let max_total_ms = policy.max_total.as_millis() as u64;
        let mut over: Vec<String> = Vec::new();
        for (conn, ep) in &self.episodes {
            let taken = ep
                .firing
                .as_ref()
                .filter(|f| !f.gate.sent() && !f.gate.stopped());
            let Some(unsent) = ep.pending.as_ref().or(taken.map(|f| &f.pending)) else {
                continue;
            };
            let deadline_ms = ep.started_at_ms.map_or(unsent.deadline_ms, |started| {
                started.saturating_add(max_total_ms).min(unsent.deadline_ms)
            });
            if unsent.attempt > policy.max_attempts || unsent.due_at_ms.max(now_ms) > deadline_ms {
                over.push(conn.clone());
            } else if let Some(f) = taken {
                f.gate.lower_deadline(deadline_ms);
            }
        }
        let mut ended: Vec<(String, u32)> = over
            .into_iter()
            .filter_map(|conn| self.stop(&conn).map(|p| (conn, p.attempt - 1)))
            .collect();
        ended.sort();
        ended
    }

    fn stop_all_unsent(&mut self) -> Vec<String> {
        let mut stopped: Vec<String> = self
            .episodes
            .drain()
            .filter_map(|(conn, mut ep)| ep.stop_unsent().map(|_| conn))
            .collect();
        stopped.sort();
        stopped
    }

    /// The resumes due by `now_ms`, taken off the wait list. Their run stays,
    /// so a resume that fails again counts on from here. Each must still
    /// pass [`Tracker::claim_send`] right before it goes out.
    pub fn take_due(&mut self, now_ms: u64) -> Vec<(String, Pending)> {
        let mut due = Vec::new();
        for (conn, ep) in self.episodes.iter_mut() {
            if ep.pending.as_ref().is_some_and(|p| p.due_at_ms <= now_ms) {
                let pending = ep.pending.take().expect("checked above");
                ep.firing = Some(Firing {
                    pending: pending.clone(),
                    gate: SendGate::default(),
                    claimed: false,
                });
                due.push((conn.clone(), pending));
            }
        }
        due.sort_by_key(|(_, p)| p.due_at_ms);
        due
    }

    /// Before resume `id` on `conn` is sent at `now_ms` as `message_id`:
    /// [`Claim::Go`] with its gate and time cap only when nobody stopped it
    /// since it was taken, it was not claimed before, and it is still within
    /// the run's caps under `policy`, the settings read right before the send
    /// (lowered since the wait began, the lower caps count). An expired run
    /// ends here. The gate stays with the run, so a stop during the send
    /// settles it without waiting for the send.
    pub fn claim_send(
        &mut self,
        conn: &str,
        id: u64,
        now_ms: u64,
        message_id: &str,
        policy: &Policy,
    ) -> Claim {
        let Some(ep) = self.episodes.get_mut(conn) else {
            return Claim::Gone;
        };
        let Some(firing) = ep
            .firing
            .as_mut()
            .filter(|f| f.pending.id == id && !f.claimed && !f.gate.stopped())
        else {
            return Claim::Gone;
        };
        let deadline_ms = ep
            .started_at_ms
            .map_or(firing.pending.deadline_ms, |started| {
                let now_cap = started.saturating_add(policy.max_total.as_millis() as u64);
                now_cap.min(firing.pending.deadline_ms)
            });
        if firing.pending.attempt > policy.max_attempts || now_ms > deadline_ms {
            let attempts = firing.pending.attempt - 1;
            self.episodes.remove(conn);
            return Claim::Expired { attempts };
        }
        firing.claimed = true;
        let gate = firing.gate.clone();
        ep.own_message_id = Some(message_id.to_string());
        Claim::Go(gate, deadline_ms)
    }

    /// Whether `conn` has a resume waiting, or taken and not stopped: its
    /// run is still going even with no turn running right now.
    pub fn is_waiting(&self, conn: &str) -> bool {
        self.episodes.get(conn).is_some_and(|ep| {
            ep.pending.is_some() || ep.firing.as_ref().is_some_and(|f| !f.gate.stopped())
        })
    }

    /// When the next resume is due.
    pub fn next_due_ms(&self) -> Option<u64> {
        self.episodes
            .values()
            .filter_map(|ep| ep.pending.as_ref().map(|p| p.due_at_ms))
            .min()
    }

    /// Every resume still waiting, by connection.
    pub fn pending(&self) -> Vec<(String, Pending)> {
        let mut all: Vec<_> = self
            .episodes
            .iter()
            .filter_map(|(conn, ep)| {
                // A resume taken, even mid-send, can be cancelled until the
                // send commits it.
                let unclaimed = ep
                    .firing
                    .as_ref()
                    .filter(|f| !f.gate.sent() && !f.gate.stopped());
                let waiting = ep.pending.clone().or(unclaimed.map(|f| f.pending.clone()));
                waiting.map(|p| (conn.clone(), p))
            })
            .collect();
        all.sort_by(|a, b| a.0.cmp(&b.0));
        all
    }
}
