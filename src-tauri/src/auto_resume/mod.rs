//! Auto-resume (#1192): a turn that ended on a temporary API failure (5xx,
//! overloaded, rate limited, no response), after the agent's own retries ran
//! out or the service said not to retry, is continued in the same
//! conversation after a backoff, within the caps in the settings. Claude and
//! Codex share it: both report the failure as the same AIR record.
//!
//! [`policy`] decides (pure), [`settings`] stores the caps, [`service`] runs
//! it off the event bus and sends the message. [`unattended`] lets the
//! automation and work-task engines hold a run while it is continued.

pub mod policy;
pub mod service;
pub mod settings;
pub mod unattended;

pub use service::{service, start, AutoResume, AutoResumeState, AutoResumeUpdate, ClearReason};

#[cfg(test)]
mod policy_tests;
#[cfg(test)]
mod service_tests;
#[cfg(test)]
pub(crate) mod unattended_tests;
