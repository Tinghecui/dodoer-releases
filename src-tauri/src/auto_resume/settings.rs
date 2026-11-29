//! The auto-resume settings: one `app_metadata` row like the other backend
//! settings, so they apply with no window open and the server reads them too.

use std::time::Duration;

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};

use super::policy::Policy;
use crate::app_error::AppCommandError;
use crate::db::service::app_metadata_service;

pub(crate) const AUTO_RESUME_SETTINGS_KEY: &str = "dodoer_auto_resume_settings";
pub(crate) const AUTO_RESUME_SETTINGS_UPDATED_EVENT: &str = "app://auto-resume-settings-updated";

pub const DEFAULT_MAX_ATTEMPTS: u32 = 20;
pub const DEFAULT_MAX_TOTAL_MINUTES: u32 = 360;
pub const DEFAULT_INITIAL_DELAY_SECONDS: u32 = 30;
pub const DEFAULT_MAX_DELAY_SECONDS: u32 = 600;

const MAX_ATTEMPTS_RANGE: (u32, u32) = (1, 200);
const MAX_TOTAL_MINUTES_RANGE: (u32, u32) = (1, 7 * 24 * 60);
const DELAY_SECONDS_RANGE: (u32, u32) = (5, 6 * 60 * 60);

fn default_true() -> bool {
    true
}
fn default_max_attempts() -> u32 {
    DEFAULT_MAX_ATTEMPTS
}
fn default_max_total_minutes() -> u32 {
    DEFAULT_MAX_TOTAL_MINUTES
}
fn default_initial_delay_seconds() -> u32 {
    DEFAULT_INITIAL_DELAY_SECONDS
}
fn default_max_delay_seconds() -> u32 {
    DEFAULT_MAX_DELAY_SECONDS
}

/// When a turn ends on a temporary API failure, send "continue" in the same
/// conversation after a wait that doubles from `initial_delay_seconds` up to
/// `max_delay_seconds`; at most `max_attempts` times and within
/// `max_total_minutes` of the first failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutoResumeSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_max_attempts")]
    pub max_attempts: u32,
    #[serde(default = "default_max_total_minutes")]
    pub max_total_minutes: u32,
    #[serde(default = "default_initial_delay_seconds")]
    pub initial_delay_seconds: u32,
    #[serde(default = "default_max_delay_seconds")]
    pub max_delay_seconds: u32,
}

impl Default for AutoResumeSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            max_total_minutes: DEFAULT_MAX_TOTAL_MINUTES,
            initial_delay_seconds: DEFAULT_INITIAL_DELAY_SECONDS,
            max_delay_seconds: DEFAULT_MAX_DELAY_SECONDS,
        }
    }
}

impl AutoResumeSettings {
    /// The policy these settings describe, or `None` when switched off.
    pub fn policy(&self) -> Option<Policy> {
        self.enabled.then(|| Policy {
            max_attempts: self.max_attempts,
            max_total: Duration::from_secs(u64::from(self.max_total_minutes) * 60),
            initial_delay: Duration::from_secs(u64::from(self.initial_delay_seconds)),
            max_delay: Duration::from_secs(u64::from(self.max_delay_seconds)),
        })
    }
}

fn check_range(name: &str, value: u32, (min, max): (u32, u32)) -> Result<(), AppCommandError> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(AppCommandError::invalid_input(format!(
            "{name} must be between {min} and {max}, got {value}"
        )))
    }
}

pub(crate) fn validate(settings: &AutoResumeSettings) -> Result<(), AppCommandError> {
    check_range("max_attempts", settings.max_attempts, MAX_ATTEMPTS_RANGE)?;
    check_range(
        "max_total_minutes",
        settings.max_total_minutes,
        MAX_TOTAL_MINUTES_RANGE,
    )?;
    check_range(
        "initial_delay_seconds",
        settings.initial_delay_seconds,
        DELAY_SECONDS_RANGE,
    )?;
    check_range(
        "max_delay_seconds",
        settings.max_delay_seconds,
        DELAY_SECONDS_RANGE,
    )?;
    if settings.max_delay_seconds < settings.initial_delay_seconds {
        return Err(AppCommandError::invalid_input(
            "max_delay_seconds must not be less than initial_delay_seconds",
        ));
    }
    Ok(())
}

/// A stored row from an older or hand-edited file, pulled back into range.
fn normalize(mut settings: AutoResumeSettings) -> AutoResumeSettings {
    let clamp = |v: u32, (min, max): (u32, u32)| v.clamp(min, max);
    settings.max_attempts = clamp(settings.max_attempts, MAX_ATTEMPTS_RANGE);
    settings.max_total_minutes = clamp(settings.max_total_minutes, MAX_TOTAL_MINUTES_RANGE);
    settings.initial_delay_seconds = clamp(settings.initial_delay_seconds, DELAY_SECONDS_RANGE);
    settings.max_delay_seconds =
        clamp(settings.max_delay_seconds, DELAY_SECONDS_RANGE).max(settings.initial_delay_seconds);
    settings
}

pub async fn load_auto_resume_settings(
    conn: &DatabaseConnection,
) -> Result<AutoResumeSettings, AppCommandError> {
    let raw = app_metadata_service::get_value(conn, AUTO_RESUME_SETTINGS_KEY)
        .await
        .map_err(AppCommandError::from)?;
    let Some(raw) = raw else {
        return Ok(AutoResumeSettings::default());
    };
    let parsed: AutoResumeSettings = serde_json::from_str(&raw).map_err(|e| {
        AppCommandError::configuration_invalid("Failed to parse stored auto-resume settings")
            .with_detail(e.to_string())
    })?;
    Ok(normalize(parsed))
}

pub async fn set_auto_resume_settings_core(
    conn: &DatabaseConnection,
    emitter: &crate::web::event_bridge::EventEmitter,
    settings: AutoResumeSettings,
) -> Result<AutoResumeSettings, AppCommandError> {
    validate(&settings)?;
    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize auto-resume settings")
            .with_detail(e.to_string())
    })?;
    let write = async {
        app_metadata_service::upsert_value(conn, AUTO_RESUME_SETTINGS_KEY, &serialized)
            .await
            .map_err(AppCommandError::from)
    };
    // Written and applied under the running service's lock, so no wait is
    // scheduled between the two by the settings being replaced.
    match super::service() {
        Some(service) => service.save_settings(settings.policy(), write).await?,
        None => write.await?,
    }
    crate::web::event_bridge::emit_event(emitter, AUTO_RESUME_SETTINGS_UPDATED_EVENT, settings);
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;
    use crate::web::event_bridge::EventEmitter;

    #[test]
    fn defaults_match_the_issue() {
        let policy = AutoResumeSettings::default().policy().unwrap();
        assert_eq!(policy.max_attempts, 20);
        assert_eq!(policy.max_total, Duration::from_secs(6 * 60 * 60));
        assert_eq!(policy.initial_delay, Duration::from_secs(30));
        assert_eq!(policy.max_delay, Duration::from_secs(600));
    }

    #[test]
    fn missing_fields_take_the_defaults_and_off_has_no_policy() {
        let parsed: AutoResumeSettings = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert_eq!(
            parsed,
            AutoResumeSettings {
                enabled: false,
                ..AutoResumeSettings::default()
            }
        );
        assert!(parsed.policy().is_none());
    }

    #[test]
    fn out_of_range_values_are_refused_and_stored_ones_clamped() {
        let bad = AutoResumeSettings {
            max_attempts: 0,
            ..AutoResumeSettings::default()
        };
        assert!(validate(&bad).is_err());
        let inverted = AutoResumeSettings {
            initial_delay_seconds: 120,
            max_delay_seconds: 60,
            ..AutoResumeSettings::default()
        };
        assert!(validate(&inverted).is_err());
        let clamped = normalize(inverted);
        assert_eq!(clamped.max_delay_seconds, 120);
        assert!(validate(&clamped).is_ok());
    }

    #[tokio::test]
    async fn settings_round_trip_through_the_database() {
        let db = fresh_in_memory_db().await;
        assert_eq!(
            load_auto_resume_settings(&db.conn).await.unwrap(),
            AutoResumeSettings::default()
        );
        let wanted = AutoResumeSettings {
            enabled: true,
            max_attempts: 3,
            max_total_minutes: 30,
            initial_delay_seconds: 10,
            max_delay_seconds: 60,
        };
        set_auto_resume_settings_core(&db.conn, &EventEmitter::Noop, wanted)
            .await
            .unwrap();
        assert_eq!(load_auto_resume_settings(&db.conn).await.unwrap(), wanted);
    }
}
