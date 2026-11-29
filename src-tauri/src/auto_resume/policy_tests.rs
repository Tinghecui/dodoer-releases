//! The records here are shaped like what the two adapters send: category and
//! actions from claude-agent-acp's `AIR_FAILURE_POLICY` and codex-acp's
//! `SESSION_FAILURE_POLICY`, titles like the CLI's error text.

use std::time::Duration;

use super::policy::{classify, Claim, Decision, FailureKind, Policy, Tracker};
use crate::acp::types::SessionFailureRecord;

static NEXT_TURN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn record(category: &str, actions: &[&str], title: &str) -> SessionFailureRecord {
    SessionFailureRecord {
        // Each record its own turn's id, as the adapters number them.
        id: format!(
            "turn-{}:error",
            NEXT_TURN.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ),
        revision: 1,
        category: category.into(),
        severity: "error".into(),
        title: title.into(),
        details: None,
        actions: actions.iter().map(|a| a.to_string()).collect(),
        resolved: false,
    }
}

fn policy() -> Policy {
    Policy {
        max_attempts: 20,
        max_total: Duration::from_secs(6 * 60 * 60),
        initial_delay: Duration::from_secs(30),
        max_delay: Duration::from_secs(600),
    }
}

// ── classify ────────────────────────────────────────────────────────────────

#[test]
fn claude_server_error_overloaded_and_rate_limit_are_temporary() {
    for r in [
        // server_error → provider_error: a 503 the CLI was told not to retry.
        record(
            "service",
            &["retry"],
            r#"API Error: 503 {"type":"error","error":{"type":"server_error","message":"upstream unavailable"}}"#,
        ),
        // overloaded
        record("service", &["retry"], "Repeated 529 Overloaded errors"),
        // rate_limited
        record("limit", &["retry"], "API Error: 429 rate limited"),
        // no response: unknown kind → provider_error
        record("service", &["retry"], "API Error: Request timed out."),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
}

#[test]
fn codex_lost_stream_overloaded_and_rate_limit_are_temporary() {
    for r in [
        // responseTooManyFailedAttempts / responseStreamDisconnected
        record(
            "connection",
            &["retry", "new_session"],
            "exceeded retry limit, last status: 503 Service Unavailable",
        ),
        // serverOverloaded
        record("service", &["retry"], "The server is overloaded."),
        // rateLimitExceeded / HTTP 429
        record("limit", &["retry"], "Rate limit reached, try again later."),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
}

#[test]
fn failures_a_person_must_fix_are_not_temporary() {
    for r in [
        // login expired / auth_required
        record("access", &["login"], "Not logged in · Please run /login"),
        // quota or a paid plan needed: quota_exhausted
        record("limit", &[], "Claude AI usage limit reached"),
        record("limit", &[], "You've hit your usage limit. Upgrade to Pro"),
        // model does not exist: bad_request
        record("request", &[], "model not found: claude-x"),
        // refusal / policy_denied
        record("request", &[], "The request was refused"),
        // context too long: context_exhausted
        record("limit", &["new_session"], "Prompt is too long"),
        // budget_exhausted
        record(
            "limit",
            &["new_session"],
            "This Claude session reached its configured budget.",
        ),
        // claude's lost worker: a new session, not a resend
        record(
            "connection",
            &["new_session"],
            "The connection to Claude was lost.",
        ),
        // internal_error
        record(
            "service",
            &["retry", "new_session"],
            "Claude Agent encountered an internal error.",
        ),
        // advisory notices
        record("unknown", &[], "Claude reported a notice."),
        // claude access_denied shares service + retry; its title gives it away
        record(
            "service",
            &["retry"],
            "API Error: 403 verification_required: verify your organization",
        ),
        record(
            "service",
            &["retry"],
            "Could not load the credentials for Bedrock",
        ),
        // codex provider_error kinds that are not about the service
        record("service", &["retry"], "sandbox error: command denied"),
        record("service", &["retry"], "API Error: 401 Unauthorized"),
        record(
            "service",
            &["retry"],
            "API Error: 400 invalid_request_error",
        ),
        // codex-acp titles a provider's 400 it files as `other` with the
        // message alone (parsers/codex tests, codex-acp 2.2.2)
        record(
            "service",
            &["retry"],
            "The model is not supported with this account.",
        ),
        record("service", &["retry"], "probe: model does not exist"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn warnings_and_settled_records_are_not_terminal_failures() {
    let mut warning = record("service", &["retry"], "Retrying Claude, attempt 3 of 10.");
    warning.severity = "warning".into();
    assert_eq!(classify(&warning), FailureKind::Other);
    let mut settled = record("service", &["retry"], "Overloaded");
    settled.resolved = true;
    assert_eq!(classify(&settled), FailureKind::Other);
}

#[test]
fn a_status_inside_an_id_is_not_read_as_a_client_error() {
    let r = record(
        "service",
        &["retry"],
        "API Error: 503 upstream unavailable (request req_401abc)",
    );
    assert_eq!(classify(&r), FailureKind::Temporary);
}

// ── backoff and caps ────────────────────────────────────────────────────────

#[test]
fn the_wait_doubles_from_thirty_seconds_up_to_ten_minutes() {
    let p = policy();
    let secs: Vec<u64> = (1..=8).map(|n| p.delay_for(n).as_secs()).collect();
    assert_eq!(secs, vec![30, 60, 120, 240, 480, 600, 600, 600]);
    assert_eq!(p.delay_for(200).as_secs(), 600);
}

const T0: u64 = 1_000_000;

#[test]
fn a_temporary_failure_schedules_a_resume_after_the_backoff() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!("expected a resume");
    };
    assert_eq!(
        (p.attempt, p.delay_ms, p.due_at_ms),
        (1, 30_000, T0 + 30_000)
    );
    assert_eq!(t.next_due_ms(), Some(T0 + 30_000));
    assert!(t.take_due(T0 + 29_999).is_empty());
    let due = t.take_due(T0 + 30_000);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].0, "c");
    assert_eq!(t.next_due_ms(), None);
}

#[test]
fn every_kind_of_other_failure_schedules_nothing() {
    for r in [
        record("access", &["login"], "Not logged in · Please run /login"),
        record("limit", &[], "Claude AI usage limit reached"),
        record("request", &[], "model not found"),
        record("request", &[], "refused"),
        record("limit", &["new_session"], "Prompt is too long"),
    ] {
        let mut t = Tracker::default();
        t.note_failure("c", &r);
        assert_eq!(
            t.turn_ended("c", Some(&policy()), T0, 0),
            Decision::Nothing,
            "{r:?}"
        );
        assert!(t.pending().is_empty());
    }
}

#[test]
fn a_turn_the_user_stopped_or_that_ended_cleanly_schedules_nothing() {
    // A cancelled turn carries no error record: nothing to answer.
    let mut t = Tracker::default();
    assert_eq!(t.turn_ended("c", Some(&policy()), T0, 0), Decision::Nothing);
    // A warning (a retry still running) is not the turn's failure.
    let mut warning = record("service", &["retry"], "Retrying");
    warning.severity = "warning".into();
    t.note_failure("c", &warning);
    assert_eq!(t.turn_ended("c", Some(&policy()), T0, 0), Decision::Nothing);
}

#[test]
fn switched_off_schedules_nothing() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    assert_eq!(t.turn_ended("c", None, T0, 0), Decision::Nothing);
}

/// Fail `n` resumes in a row; returns the decision of the last turn end.
fn fail_repeatedly(t: &mut Tracker, policy: &Policy, n: u32) -> (Vec<u64>, Decision) {
    let mut now = T0;
    let mut delays = Vec::new();
    loop {
        t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
        match t.turn_ended("c", Some(policy), now, 0) {
            Decision::Schedule(p) => {
                delays.push(p.delay_ms / 1000);
                now = p.due_at_ms;
                assert_eq!(t.take_due(now).len(), 1);
                assert!(matches!(
                    t.claim_send("c", p.id, now, "m", policy),
                    Claim::Go(..)
                ));
                t.resume_started("c");
                if delays.len() as u32 > n {
                    panic!("more resumes than the cap");
                }
            }
            other => return (delays, other),
        }
    }
}

#[test]
fn resumes_stop_at_the_attempt_cap() {
    let p = Policy {
        max_attempts: 3,
        ..policy()
    };
    let mut t = Tracker::default();
    let (delays, last) = fail_repeatedly(&mut t, &p, 3);
    assert_eq!(delays, vec![30, 60, 120]);
    assert_eq!(last, Decision::Exhausted { attempts: 3 });
    assert!(t.pending().is_empty());
    // The run is over: a later failure starts a new one from attempt 1.
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p2) = t.turn_ended("c", Some(&p), T0 + 10_000_000, 0) else {
        panic!("a new run");
    };
    assert_eq!(p2.attempt, 1);
}

#[test]
fn resumes_stop_at_the_time_cap() {
    // 30 + 60 + 120 = 210 s fit in four minutes; the next 240 s wait does not.
    let p = Policy {
        max_total: Duration::from_secs(4 * 60),
        ..policy()
    };
    let mut t = Tracker::default();
    let (delays, last) = fail_repeatedly(&mut t, &p, 20);
    assert_eq!(delays, vec![30, 60, 120]);
    assert_eq!(last, Decision::Exhausted { attempts: 3 });
}

#[test]
fn the_default_caps_stop_within_twenty_resumes_and_six_hours() {
    let mut t = Tracker::default();
    let (delays, last) = fail_repeatedly(&mut t, &policy(), 20);
    assert!(delays.len() <= 20);
    assert!(delays.iter().sum::<u64>() <= 6 * 60 * 60);
    assert!(matches!(last, Decision::Exhausted { .. }));
}

#[test]
fn a_clean_turn_ends_the_run() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(_) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    t.resume_started("c");
    // The resumed turn worked.
    assert_eq!(
        t.turn_ended("c", Some(&policy()), T0 + 60_000, 0),
        Decision::Nothing
    );
    // The next failure is attempt 1 again.
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0 + 90_000, 0) else {
        panic!();
    };
    assert_eq!((p.attempt, p.delay_ms), (1, 30_000));
}

#[test]
fn stopping_drops_the_waiting_resume() {
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.note_failure("b", &record("limit", &["retry"], "rate limited"));
    t.turn_ended("a", Some(&policy()), T0, 0);
    t.turn_ended("b", Some(&policy()), T0, 0);
    assert!(t.stop("a").is_some());
    assert!(t.stop("a").is_none());
    let due = t.take_due(T0 + 60_000);
    assert_eq!(
        due.iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>(),
        vec!["b"]
    );
}

#[test]
fn a_resume_stopped_after_it_was_taken_does_not_go_out() {
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.note_failure("b", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("a", Some(&policy()), T0, 0);
    t.turn_ended("b", Some(&policy()), T0, 0);
    // Both taken at once; "b" is cancelled while "a" is still being sent.
    let due = t.take_due(T0 + 30_000);
    assert_eq!(due.len(), 2);
    assert!(t.stop("b").is_some(), "a taken resume can still be stopped");
    let id = |conn: &str| due.iter().find(|(c, _)| c == conn).unwrap().1.id;
    assert!(matches!(
        t.claim_send("a", id("a"), T0 + 30_000, "m", &policy()),
        Claim::Go(..)
    ));
    assert_eq!(
        t.claim_send("b", id("b"), T0 + 30_000, "m", &policy()),
        Claim::Gone
    );
    // A claim is good once.
    assert_eq!(
        t.claim_send("a", id("a"), T0 + 30_000, "m", &policy()),
        Claim::Gone
    );
}

#[test]
fn switching_off_stops_waiting_and_taken_resumes() {
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.note_failure("b", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("a", Some(&policy()), T0, 0);
    t.turn_ended("b", Some(&policy()), T0 + 60_000, 0);
    let due = t.take_due(T0 + 30_000);
    assert_eq!(t.stop_all(), vec!["a".to_string(), "b".to_string()]);
    assert!(t.pending().is_empty());
    assert_eq!(
        t.claim_send("a", due[0].1.id, T0 + 30_000, "m", &policy()),
        Claim::Gone
    );
}

#[test]
fn a_resume_that_misses_the_time_cap_is_not_sent() {
    // One minute in all; the first resume is due after 30 s, but the
    // machine sleeps two minutes before it is sent.
    let p = Policy {
        max_total: Duration::from_secs(60),
        ..policy()
    };
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(pending) = t.turn_ended("c", Some(&p), T0, 0) else {
        panic!("expected a resume");
    };
    assert_eq!(pending.deadline_ms, T0 + 60_000);
    let late = T0 + 150_000;
    assert_eq!(t.take_due(late).len(), 1);
    assert_eq!(
        t.claim_send("c", pending.id, late, "m", &p),
        Claim::Expired { attempts: 0 }
    );
    // The run is over.
    assert!(t.stop("c").is_none());
}

#[test]
fn a_refused_connection_is_temporary_and_a_refusal_is_not() {
    for r in [
        record(
            "connection",
            &["retry", "new_session"],
            "Connection refused",
        ),
        record(
            "service",
            &["retry"],
            "API Error: 503 upstream connect error: connection refused",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    let refusal = record(
        "service",
        &["retry"],
        "Claude Fable 5.1 model_refusal_fallback: refusal",
    );
    assert_eq!(classify(&refusal), FailureKind::Other);
}

#[test]
fn a_cancel_after_the_resume_went_out_keeps_the_runs_count() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(_) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    t.resume_started("c");
    // The cancel arrives late: nothing is waiting, and nothing is reset.
    assert!(t.cancel("c").is_none());
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0 + 60_000, 0) else {
        panic!();
    };
    assert_eq!((p.attempt, p.delay_ms), (2, 60_000));
    // A cancel while it waits ends the run.
    assert!(t.cancel("c").is_some());
    assert!(t.pending().is_empty());
}

#[test]
fn an_older_revision_replayed_after_a_newer_one_is_ignored() {
    let mut newer = record("access", &["login"], "Not logged in · Please run /login");
    newer.revision = 2;
    let mut older = record("service", &["retry"], "API Error: 503");
    older.id = newer.id.clone();
    older.revision = 1;
    let mut t = Tracker::default();
    t.note_failure("c", &newer);
    t.note_failure("c", &older);
    assert_eq!(t.turn_ended("c", Some(&policy()), T0, 0), Decision::Nothing);
    // An equal revision is a replay too.
    let mut t = Tracker::default();
    t.note_failure("c", &newer);
    let mut replay = older.clone();
    replay.revision = 2;
    t.note_failure("c", &replay);
    assert_eq!(t.turn_ended("c", Some(&policy()), T0, 0), Decision::Nothing);
    // A newer warning for the id supersedes its error.
    let mut t = Tracker::default();
    t.note_failure("c", &older);
    let mut warning = older.clone();
    warning.revision = 2;
    warning.severity = "warning".into();
    t.note_failure("c", &warning);
    assert_eq!(t.turn_ended("c", Some(&policy()), T0, 0), Decision::Nothing);
}

#[test]
fn a_resume_taken_but_not_yet_claimed_is_still_listed_and_cancellable() {
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.note_failure("b", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("a", Some(&policy()), T0, 0);
    t.turn_ended("b", Some(&policy()), T0, 0);
    let due = t.take_due(T0 + 30_000);
    // "a" is being sent, "b" waits its turn: until a send commits, both are
    // still the window's to see and cancel.
    let a = due.iter().find(|(c, _)| c == "a").unwrap().1.id;
    let Claim::Go(gate, _) = t.claim_send("a", a, T0 + 30_000, "m", &policy()) else {
        panic!();
    };
    let listed: Vec<String> = t.pending().into_iter().map(|(c, _)| c).collect();
    assert_eq!(listed, vec!["a".to_string(), "b".to_string()]);
    assert!(t.cancel("b").is_some());
    // "a" is mid-send: a cancel settles its gate first, so the send loses.
    assert!(t.cancel("a").is_some());
    assert!(gate.stopped());
}

#[test]
fn only_the_exact_id_the_tracker_sent_is_its_own() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    let Claim::Go(..) = t.claim_send("c", p.id, T0 + 30_000, "auto-resume-2", &policy()) else {
        panic!();
    };
    assert!(t.is_own_message("c", "auto-resume-2"));
    // Same prefix, another id: a user's message, not this tracker's.
    assert!(!t.is_own_message("c", "auto-resume-1"));
    assert!(!t.is_own_message("other", "auto-resume-2"));
}

#[test]
fn a_late_cleanup_for_an_old_resume_leaves_a_newer_wait_alone() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(old) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    // Cancelled mid-send; the user then works on and hits a new failure.
    assert!(t.cancel("c").is_some());
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(new) = t.turn_ended("c", Some(&policy()), T0 + 90_000, 1) else {
        panic!();
    };
    // The old send finishes late and cleans up after itself only.
    assert!(t.stop_if("c", old.id).is_none());
    assert_eq!(t.pending().len(), 1);
    assert!(t.stop_if("c", new.id).is_some());
    assert!(t.pending().is_empty());
}

#[test]
fn a_resume_claimed_but_not_committed_is_still_listed() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    let Claim::Go(gate, _) = t.claim_send("c", p.id, T0 + 30_000, "m", &policy()) else {
        panic!();
    };
    // Waiting for the prompt lock or channel room: still cancellable.
    assert_eq!(t.pending().len(), 1);
    assert!(t.cancel("c").is_some());
    assert!(gate.stopped());
    assert!(t.pending().is_empty());
}

#[test]
fn access_denied_without_a_status_is_not_temporary() {
    let r = record("service", &["retry"], "Access denied");
    assert_eq!(classify(&r), FailureKind::Other);
}

#[test]
fn missed_events_keep_a_connection_stopped_until_the_user_writes() {
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("a", Some(&policy()), T0, 0);
    assert_eq!(t.halt_all(), vec!["a".to_string()]);
    // A failure that follows starts no new run from zero tries.
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    assert_eq!(
        t.turn_ended("a", Some(&policy()), T0 + 1_000, 1),
        Decision::Nothing
    );
    // Connections without a run when events were missed are not held.
    t.note_failure("b", &record("service", &["retry"], "Overloaded"));
    assert!(matches!(
        t.turn_ended("b", Some(&policy()), T0, 0),
        Decision::Schedule(_)
    ));
    // Once the user writes, a new run may start.
    assert!(t.user_message("a").is_none());
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    assert!(matches!(
        t.turn_ended("a", Some(&policy()), T0 + 2_000, 2),
        Decision::Schedule(p) if p.attempt == 1
    ));
}

#[test]
fn a_gateway_error_or_timeout_that_reads_like_a_person_fix_is_still_temporary() {
    for r in [
        record(
            "service",
            &["retry"],
            "502 Bad Gateway: invalid response from upstream",
        ),
        record(
            "service",
            &["retry"],
            "API Error: 504 upstream took too long to respond",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    for r in [
        record(
            "service",
            &["retry"],
            "Invalid request: messages must not be empty",
        ),
        record(
            "service",
            &["retry"],
            "input is too long for the requested model",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn caps_lowered_while_a_resume_waited_stop_it_at_the_send() {
    // Two resumes went out; the third waits.
    let mut now = T0;
    let mut third = None;
    let mut t = Tracker::default();
    for _ in 0..3 {
        t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
        let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), now, 0) else {
            panic!("expected a resume");
        };
        now = p.due_at_ms;
        assert_eq!(t.take_due(now).len(), 1);
        if p.attempt == 3 {
            third = Some(p);
            break;
        }
        assert!(matches!(
            t.claim_send("c", p.id, now, "m", &policy()),
            Claim::Go(..)
        ));
        t.resume_started("c");
    }
    let third = third.unwrap();
    // The cap is now two resumes: the third does not go out.
    let two = Policy {
        max_attempts: 2,
        ..policy()
    };
    assert_eq!(
        t.claim_send("c", third.id, now, "m", &two),
        Claim::Expired { attempts: 2 }
    );

    // The time cap lowered below the time already spent: the same.
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!("expected a resume");
    };
    assert_eq!(t.take_due(p.due_at_ms).len(), 1);
    let short = Policy {
        max_total: Duration::from_secs(10),
        ..policy()
    };
    assert_eq!(
        t.claim_send("c", p.id, p.due_at_ms, "m", &short),
        Claim::Expired { attempts: 0 }
    );

    // Lowered but still ahead: it goes out, by the lower time cap.
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "API Error: 503"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!("expected a resume");
    };
    assert_eq!(t.take_due(p.due_at_ms).len(), 1);
    let hour = Policy {
        max_total: Duration::from_secs(60 * 60),
        ..policy()
    };
    let Claim::Go(_, deadline_ms) = t.claim_send("c", p.id, p.due_at_ms, "m", &hour) else {
        panic!("expected the send to go ahead");
    };
    assert_eq!(deadline_ms, T0 + 60 * 60_000);
}

#[test]
fn only_a_number_given_as_the_response_status_is_a_client_error() {
    let mut retry_in = record("limit", &["retry"], "429 Too Many Requests");
    retry_in.details = Some("429 Too Many Requests, retry in 400 ms".into());
    for r in [
        retry_in,
        record("service", &["retry"], "API Error: 503, retried 403 times"),
        record("service", &["retry"], "Overloaded; wait 404 seconds"),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    for r in [
        record("service", &["retry"], "HTTP 401"),
        record("service", &["retry"], "status code 422"),
        record("service", &["retry"], "Upstream said 403 Forbidden"),
        record("service", &["retry"], "413 Payload Too Large"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn missed_events_keep_the_sent_resume_as_this_trackers_own() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    t.take_due(T0 + 30_000);
    let Claim::Go(..) = t.claim_send("c", p.id, T0 + 30_000, "auto-resume-1", &policy()) else {
        panic!();
    };
    t.halt_all();
    // The echo read after the gap is still the tracker's, not the user's.
    assert!(t.is_own_message("c", "auto-resume-1"));
    assert!(!t.is_own_message("c", "user-1"));
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    assert_eq!(
        t.turn_ended("c", Some(&policy()), T0 + 60_000, 2),
        Decision::Nothing
    );
    // A later gap with no new resume does not forget the id.
    t.halt_all();
    assert!(t.is_own_message("c", "auto-resume-1"));
}

#[test]
fn another_turn_ending_during_the_wait_drops_the_resume() {
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(p) = t.turn_ended("c", Some(&policy()), T0, 0) else {
        panic!();
    };
    assert_eq!(
        t.turn_ended("c", Some(&policy()), T0 + 1_000, 1),
        Decision::Dropped(p)
    );
    assert!(t.pending().is_empty());
    // With no wait left, a clean turn end has nothing to drop.
    assert_eq!(
        t.turn_ended("c", Some(&policy()), T0 + 2_000, 2),
        Decision::Nothing
    );
}

#[test]
fn a_rate_limit_or_lost_connection_is_read_by_its_shape_not_its_wording() {
    for r in [
        record(
            "limit",
            &["retry"],
            "429 rate limit exceeded for this API key, retry in 30 seconds",
        ),
        record(
            "limit",
            &["retry"],
            "Rate limited: not allowed to send more right now",
        ),
        record(
            "connection",
            &["retry", "new_session"],
            "stream disconnected: permission to reach the upstream was lost",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    // A spent quota or an unpaid bill filed as a rate limit, and a
    // permanent status, still stop it.
    for r in [
        record("limit", &["retry"], "429 You exceeded your current quota"),
        record("limit", &["retry"], "Your credit balance is too low"),
        record(
            "limit",
            &["retry"],
            "API Error: 401 rate limit for this API key",
        ),
        record("connection", &["retry"], "HTTP 403"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
    // `service` with `retry` is shared with access_denied, so its wording
    // still decides.
    let r = record("service", &["retry"], "Overloaded: check your API key");
    assert_eq!(classify(&r), FailureKind::Other);
}

#[test]
fn a_quota_that_refills_shortly_is_a_rate_limit_and_one_that_does_not_stops() {
    let mut per_minute = record("limit", &["retry"], "Rate limited");
    per_minute.details = Some("429 per-minute quota exceeded, retry in 30 seconds".into());
    for r in [
        per_minute,
        // A full stop after the unit, or after the number, is punctuation.
        record(
            "limit",
            &["retry"],
            "429 quota exceeded, retry in 30 seconds.",
        ),
        record(
            "limit",
            &["retry"],
            "quota exceeded. Please retry after 45s.",
        ),
        record("limit", &["retry"], "quota exceeded, retry in 1.5 minutes"),
        record(
            "limit",
            &["retry"],
            "Quota exceeded for requests per minute",
        ),
        record("limit", &["retry"], "quota exceeded, try again in 2 min"),
        record("connection", &["retry"], "quota exceeded, retry after 45s"),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    for r in [
        record(
            "limit",
            &["retry"],
            "Daily quota exceeded, retry in 5 hours",
        ),
        record("limit", &["retry"], "quota exceeded"),
        record(
            "limit",
            &["retry"],
            "You exceeded your current quota, retry in 30 seconds after checking billing",
        ),
        record(
            "limit",
            &["retry"],
            "usage limit reached, try again in 30 minutes",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn a_lost_connection_that_asks_for_a_new_sign_in_stops() {
    let mut expired = record("connection", &["retry"], "Connection lost");
    expired.details = Some("stream disconnected: credentials expired, please sign in again".into());
    for r in [
        expired,
        record(
            "connection",
            &["retry", "new_session"],
            "Please log in again",
        ),
        record(
            "connection",
            &["retry"],
            "stream closed: access token expired",
        ),
        record("connection", &["retry"], "refresh token was revoked"),
        record("connection", &["retry"], "Authentication failed, reconnect"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn a_service_failure_that_asks_for_a_new_sign_in_or_says_nothing_stops() {
    let mut expired = record("service", &["retry"], "");
    expired.details = Some("Your session has expired".into());
    for r in [
        expired,
        record("service", &["retry"], "OAuth token has expired"),
        record("service", &["retry"], "Please sign-in again to continue"),
        // No title and no details: an overload and an access refusal look
        // the same.
        record("service", &["retry"], ""),
        record("service", &["retry"], "  "),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn a_thread_another_provider_encrypted_is_not_temporary() {
    // codex-acp files `invalid_encrypted_content` as a retryable provider
    // error with only its explanation as the title: a retry in the same
    // thread fails the same way until the provider or the thread changes.
    let explained = crate::acp::service_error::INVALID_ENCRYPTED_CONTENT_MESSAGE;
    let mut raw = record("service", &["retry"], "Provider returned error");
    raw.details = Some(
        "The encrypted content for item rs_1 could not be verified. Reason: Encrypted content could not be decrypted or parsed."
            .into(),
    );
    for r in [
        record("service", &["retry"], explained),
        raw,
        record(
            "service",
            &["retry"],
            "Switch back to the previous provider or start a new thread.",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn lowered_caps_end_a_resume_not_yet_sent() {
    let p = policy();
    let mut t = Tracker::default();
    for (conn, ended_at) in [("a", T0), ("b", T0), ("c", T0 + 60_000)] {
        t.note_failure(conn, &record("service", &["retry"], "Overloaded"));
        t.turn_ended(conn, Some(&p), ended_at, 0);
    }
    // "a" is taken and claimed (its send waits for the prompt lock), "b" is
    // taken and not yet claimed, "c" still waits.
    let due = t.take_due(T0 + 30_000);
    assert_eq!(due.len(), 2);
    let id = |conn: &str| due.iter().find(|(c, _)| c == conn).unwrap().1.id;
    let Claim::Go(gate_a, _) = t.claim_send("a", id("a"), T0 + 30_000, "m", &p) else {
        panic!("a goes");
    };
    // Caps that still allow them change nothing.
    assert!(t.tighten(&p, T0 + 30_000).is_empty());
    // No resume allowed any more: all three end, the claimed send too.
    let none = Policy {
        max_attempts: 0,
        ..p
    };
    assert_eq!(
        t.tighten(&none, T0 + 30_000),
        vec![
            ("a".to_string(), 0),
            ("b".to_string(), 0),
            ("c".to_string(), 0)
        ]
    );
    assert!(gate_a.stopped(), "the waiting send is stopped at its gate");
    assert_eq!(
        t.claim_send("b", id("b"), T0 + 30_000, "m", &p),
        Claim::Gone
    );
    assert!(t.pending().is_empty());

    // A time cap lowered below the time already spent ends a waiting resume.
    let mut t = Tracker::default();
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("c", Some(&p), T0, 0);
    let one_minute = Policy {
        max_total: Duration::from_secs(60),
        ..p
    };
    assert!(
        t.tighten(&one_minute, T0 + 10_000).is_empty(),
        "due in 30 s, within a minute"
    );
    assert_eq!(
        t.tighten(&one_minute, T0 + 61_000),
        vec![("c".to_string(), 0)]
    );
    assert!(t.pending().is_empty());
}

#[test]
fn a_lowered_time_cap_reaches_a_send_already_under_way() {
    // Taken and claimed at 30 s under a six-hour cap; its send waits for
    // channel room. At 40 s the cap drops to a minute: still allowed, but
    // the send must now stop at 60 s, not six hours in.
    let p = policy();
    let mut t = Tracker::default();
    t.note_failure("a", &record("service", &["retry"], "Overloaded"));
    t.turn_ended("a", Some(&p), T0, 0);
    let (_, pending) = t.take_due(T0 + 30_000).pop().unwrap();
    let Claim::Go(gate, deadline_ms) = t.claim_send("a", pending.id, T0 + 30_000, "m", &p) else {
        panic!("a goes");
    };
    assert_eq!(deadline_ms, T0 + 6 * 60 * 60_000);
    assert_eq!(gate.deadline_ms(), u64::MAX);
    let one_minute = Policy {
        max_total: Duration::from_secs(60),
        ..p
    };
    assert!(t.tighten(&one_minute, T0 + 40_000).is_empty());
    assert!(!gate.stopped());
    assert_eq!(gate.deadline_ms(), T0 + 60_000);
    // Raising it again does not lift the lower cap.
    assert!(t.tighten(&p, T0 + 45_000).is_empty());
    assert_eq!(gate.deadline_ms(), T0 + 60_000);
}

#[test]
fn short_capacity_is_an_overload_and_short_funds_are_a_bill() {
    for r in [
        record("service", &["retry"], "503 Insufficient capacity"),
        record(
            "service",
            &["retry"],
            "Insufficient capacity, please try again later",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
    for r in [
        record(
            "service",
            &["retry"],
            "Insufficient funds: 503 upstream unavailable",
        ),
        record("service", &["retry"], "insufficient_balance"),
        record(
            "limit",
            &["retry"],
            "Insufficient balance, top up to continue",
        ),
        record(
            "connection",
            &["retry", "new_session"],
            "insufficient_funds",
        ),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
}

#[test]
fn a_service_failure_that_names_no_passing_cause_is_not_temporary() {
    // codex-acp keeps only the reason phrase of a 400 it files as a generic
    // `provider_error`; and text that names no cause at all is not
    // understood, so the answer is no.
    for r in [
        record("service", &["retry"], "Bad Request"),
        record("service", &["retry"], "provider_error: Bad Request"),
        record("service", &["retry"], "Unprocessable Entity"),
        record("service", &["retry"], "Provider returned error"),
        record("service", &["retry"], "Something went wrong"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
    for r in [
        record("service", &["retry"], "API Error: 500"),
        record(
            "service",
            &["retry"],
            "stream disconnected before completion",
        ),
        record("service", &["retry"], "Internal server error"),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
}

#[test]
fn a_turn_that_ended_before_switching_off_is_not_continued_after_switching_on() {
    let p = policy();
    let mut t = Tracker::default();
    // Its failure and turn end are still unread when the switch goes off at
    // two ended turns; switched on again, they are read.
    assert!(t.switched_off(vec![("c".into(), 2)]).is_empty());
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    assert_eq!(t.turn_ended("c", Some(&p), T0, 2), Decision::Nothing);
    assert!(t.pending().is_empty());
    // A turn that ends after switching on again is continued as usual.
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    assert!(matches!(
        t.turn_ended("c", Some(&p), T0, 3),
        Decision::Schedule(_)
    ));
}

#[test]
fn a_lost_connection_that_names_a_fault_in_the_request_stops() {
    let mut no_model = record("connection", &["retry"], "Connection lost");
    no_model.details = Some("stream disconnected: model does not exist".into());
    for r in [
        no_model,
        record(
            "connection",
            &["retry", "new_session"],
            "stream closed: invalid_request_error",
        ),
        record(
            "connection",
            &["retry"],
            "stream disconnected: blocked by content policy",
        ),
        record(
            "connection",
            &["retry"],
            "stream disconnected: prompt is too long",
        ),
        record("connection", &["retry"], "stream disconnected: Bad Request"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
    let r = record(
        "connection",
        &["retry"],
        "stream disconnected: connection reset by peer",
    );
    assert_eq!(classify(&r), FailureKind::Temporary);
}

#[test]
fn a_5xx_counts_only_as_the_response_status_not_a_request_id() {
    for r in [
        record(
            "service",
            &["retry"],
            "Provider returned error (request id: 503)",
        ),
        record("service", &["retry"], "Provider returned error, trace 500"),
    ] {
        assert_eq!(classify(&r), FailureKind::Other, "{r:?}");
    }
    let mut status_only = record("service", &["retry"], "Provider returned error");
    status_only.details = Some("502".into());
    for r in [
        status_only,
        record("service", &["retry"], "503"),
        record("service", &["retry"], "HTTP 500"),
        record("service", &["retry"], "provider_error: status 529"),
        record("service", &["retry"], "Provider said 502 Bad Gateway"),
    ] {
        assert_eq!(classify(&r), FailureKind::Temporary, "{r:?}");
    }
}

#[test]
fn the_time_cap_counts_from_the_turn_end_not_from_its_late_read() {
    let p = policy();
    let mut t = Tracker::default();
    // The turn ended at T0; its end is read only seven hours later, past
    // the six-hour cap: nothing is scheduled.
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let late = T0 + 7 * 60 * 60 * 1000;
    assert_eq!(
        t.turn_ended_at("c", Some(&p), T0, late, 0),
        Decision::Exhausted { attempts: 0 }
    );
    // Read an hour late, the cap still counts from T0.
    t.note_failure("c", &record("service", &["retry"], "Overloaded"));
    let Decision::Schedule(pending) = t.turn_ended_at("c", Some(&p), T0, T0 + 3_600_000, 1) else {
        panic!();
    };
    assert_eq!(pending.deadline_ms, T0 + 6 * 60 * 60 * 1000);
    assert_eq!(pending.due_at_ms, T0 + 3_600_000 + 30_000);
}
