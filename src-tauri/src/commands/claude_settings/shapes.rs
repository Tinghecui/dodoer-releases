//! Which values Claude Code accepts under the keys of its `settings.json`.
//!
//! One wrong value can cost the whole file: with `"model": 5` or
//! `"permissions": {"allow": "Bash"}` Claude Code starts without any of it, the
//! user's language, hooks and rules included. So a value of the official file
//! is checked against this table before it is put into the file in use.
//!
//! `shapes.json` was made by starting Claude Code 2.1.354 (the relay's) on some
//! 8500 settings files with one wrong value each; how, and what to do when the
//! relay moves on, is in `.cowork/journal/2026-12-25-ccr-settings-step5.md`.
//! Where a wrong value costs the whole file the table goes all the way down.
//! Where Claude Code only leaves that one setting out, it has the outermost
//! type. A key that is not in it is one Claude Code does not look at.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acp::agent_process::is_env_name;

/// By [`super::ClaudeUnusedSetting::path`], without the ones of `env`.
static SHAPES: LazyLock<BTreeMap<String, Shape>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("shapes.json")).expect("shapes.json is checked by a test")
});

/// Integers beyond this are not exact in JavaScript, and refused there.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Shape {
    Any,
    /// Has rules of its own that are not repeated here, and costs the whole
    /// file when it breaks one: never brought over.
    Unchecked,
    Boolean,
    Number,
    String,
    NonEmpty,
    /// The name of a variable.
    Name,
    Words(Vec<String>),
    Range(Range),
    List(Box<Shape>),
    Map(Box<Shape>),
    /// By key; one that ends in `?` may be missing. Others are let through.
    Object(BTreeMap<String, Shape>),
    OneOf(Vec<Shape>),
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Range {
    integer: bool,
    min: Option<f64>,
    above: Option<f64>,
    max: Option<f64>,
}

/// What a value has to be, in a few words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeExpected {
    pub kind: ClaudeExpectedKind,
    /// `"plan"` for a word, `≥ 1` for a number.
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClaudeExpectedKind {
    String,
    NonEmpty,
    TextWithoutNul,
    VariableName,
    Number,
    Integer,
    Boolean,
    List,
    Object,
    Word,
}

/// Why a value cannot be brought over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeValueProblem {
    /// Where in the value, `network.allowedDomains[0]`; empty for all of it.
    pub at: String,
    /// Any of these would do. Empty when codeg cannot tell.
    pub expected: Vec<ClaudeExpected>,
}

impl ClaudeValueProblem {
    /// The value itself is not the `kind` it has to be.
    pub(super) fn not(kind: ClaudeExpectedKind) -> Self {
        Self {
            at: String::new(),
            expected: vec![kind.into()],
        }
    }
}

impl From<ClaudeExpectedKind> for ClaudeExpected {
    fn from(kind: ClaudeExpectedKind) -> Self {
        Self { kind, detail: None }
    }
}

/// What is wrong with `value` as the setting `path`.
pub(super) fn problem(path: &str, value: &Value) -> Option<ClaudeValueProblem> {
    let found = check(SHAPES.get(path)?, value, &mut Vec::new())?;
    let at = found.at.concat();
    Some(ClaudeValueProblem {
        at: at.strip_prefix('.').unwrap_or(&at).to_string(),
        expected: found.expected,
    })
}

struct Found {
    /// `.key` or `[index]`, from the outside in.
    at: Vec<String>,
    expected: Vec<ClaudeExpected>,
}

fn check(shape: &Shape, value: &Value, at: &mut Vec<String>) -> Option<Found> {
    let inside = |step: String, shape: &Shape, value: &Value, at: &mut Vec<String>| {
        at.push(step);
        let found = check(shape, value, at);
        at.pop();
        found
    };
    let accepted = match shape {
        Shape::Any => true,
        Shape::Unchecked => false,
        Shape::Boolean => value.is_boolean(),
        Shape::Number => value.is_number(),
        Shape::String => value.is_string(),
        Shape::NonEmpty => value.as_str().is_some_and(|text| !text.is_empty()),
        Shape::Name => value.as_str().is_some_and(is_env_name),
        Shape::Words(words) => value
            .as_str()
            .is_some_and(|text| words.iter().any(|word| word == text)),
        Shape::Range(range) => value.as_f64().is_some_and(|number| range.has(number)),
        Shape::List(item) => match value.as_array() {
            Some(list) => {
                return list
                    .iter()
                    .enumerate()
                    .find_map(|(i, value)| inside(format!("[{i}]"), item, value, at));
            }
            None => false,
        },
        Shape::Map(item) => match value.as_object() {
            Some(map) => {
                return map
                    .iter()
                    .find_map(|(key, value)| inside(format!(".{key}"), item, value, at));
            }
            None => false,
        },
        Shape::Object(keys) => match value.as_object() {
            Some(map) => {
                return keys.iter().find_map(|(key, shape)| {
                    let (name, optional) = match key.strip_suffix('?') {
                        Some(name) => (name, true),
                        None => (key.as_str(), false),
                    };
                    match map.get(name) {
                        None if optional => None,
                        found => {
                            inside(format!(".{name}"), shape, found.unwrap_or(&Value::Null), at)
                        }
                    }
                });
            }
            None => false,
        },
        Shape::OneOf(shapes) => {
            let mut nearest: Option<Found> = None;
            for shape in shapes {
                let found = check(shape, value, at)?;
                match &mut nearest {
                    Some(best) if best.at.len() > found.at.len() => {}
                    Some(best) if best.at == found.at => best.expected.extend(found.expected),
                    _ => nearest = Some(found),
                }
            }
            return nearest;
        }
    };
    (!accepted).then(|| Found {
        at: at.clone(),
        expected: shape.expected(),
    })
}

impl Shape {
    fn expected(&self) -> Vec<ClaudeExpected> {
        let kind = match self {
            Self::Any | Self::Unchecked => return Vec::new(),
            Self::OneOf(shapes) => return shapes.iter().flat_map(Self::expected).collect(),
            Self::Words(words) => {
                return words
                    .iter()
                    .map(|word| ClaudeExpected {
                        kind: ClaudeExpectedKind::Word,
                        detail: Some(format!("\"{word}\"")),
                    })
                    .collect();
            }
            Self::Range(range) => return vec![range.expected()],
            Self::Boolean => ClaudeExpectedKind::Boolean,
            Self::Number => ClaudeExpectedKind::Number,
            Self::String => ClaudeExpectedKind::String,
            Self::NonEmpty => ClaudeExpectedKind::NonEmpty,
            Self::Name => ClaudeExpectedKind::VariableName,
            Self::List(_) => ClaudeExpectedKind::List,
            Self::Map(_) | Self::Object(_) => ClaudeExpectedKind::Object,
        };
        vec![kind.into()]
    }
}

impl Range {
    fn has(&self, number: f64) -> bool {
        (!self.integer || number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER)
            && self.min.is_none_or(|min| number >= min)
            && self.above.is_none_or(|above| number > above)
            && self.max.is_none_or(|max| number <= max)
    }

    fn expected(&self) -> ClaudeExpected {
        let bounds: Vec<String> = [("≥", self.min), (">", self.above), ("≤", self.max)]
            .into_iter()
            .filter_map(|(sign, bound)| bound.map(|bound| format!("{sign} {bound}")))
            .collect();
        ClaudeExpected {
            kind: if self.integer {
                ClaudeExpectedKind::Integer
            } else {
                ClaudeExpectedKind::Number
            },
            detail: (!bounds.is_empty()).then(|| bounds.join(", ")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `None` when `value` can be brought over, else where and what instead.
    fn said(path: &str, value: Value) -> Option<(String, String)> {
        let problem = problem(path, &value)?;
        let expected: Vec<String> = problem
            .expected
            .iter()
            .map(|one| match (&one.kind, &one.detail) {
                (ClaudeExpectedKind::Word, Some(word)) => word.clone(),
                (kind, detail) => format!("{kind:?} {}", detail.as_deref().unwrap_or_default())
                    .trim_end()
                    .to_string(),
            })
            .collect();
        Some((problem.at, expected.join(" | ")))
    }

    fn wrong(at: &str, expected: &str) -> Option<(String, String)> {
        Some((at.to_string(), expected.to_string()))
    }

    /// The table reads, and has the keys a wrong value was seen to cost the
    /// whole file under.
    #[test]
    fn the_table_covers_the_keys_that_cost_the_whole_file() {
        assert!(SHAPES.len() > 150, "{}", SHAPES.len());
        for path in [
            "model",
            "language",
            "permissions",
            "permissions.allow",
            "permissions.deny",
            "permissions.ask",
            "permissions.defaultMode",
            "permissions.additionalDirectories",
            "sandbox",
            "enabledPlugins",
            "outputStyle",
        ] {
            assert!(SHAPES.contains_key(path), "{path}");
        }
        // Listed by other rules, or copied by ccr itself.
        for path in ["env", "hooks", "statusLine", "apiKeyHelper"] {
            assert!(!SHAPES.contains_key(path), "{path}");
        }
    }

    #[test]
    fn good_values_and_unknown_keys_pass() {
        for (path, value) in [
            ("model", json!("opus")),
            ("permissions.allow", json!([])),
            ("permissions.allow", json!(["Bash(ls:*)", "Read"])),
            ("permissions.defaultMode", json!("plan")),
            ("permissions.somethingNew", json!(5)),
            ("somethingNew", json!({ "a": [1, null] })),
            ("attribution", json!(false)),
            ("attribution", json!({ "commit": "", "other": 1 })),
            ("enabledPlugins", json!({ "a@b": true, "c@d": ["x"] })),
            ("skillListingMaxDescChars", json!(5.0)),
            ("skillListingBudgetFraction", json!(1)),
            ("sandbox", json!({ "network": { "allowedDomains": ["a"] } })),
            ("strictKnownMarketplaces", json!([])),
        ] {
            assert_eq!(said(path, value.clone()), None, "{path}: {value}");
        }
    }

    #[test]
    fn a_wrong_value_is_told_with_where_and_what_instead() {
        for (path, value, at, expected) in [
            ("model", json!(5), "", "String"),
            ("model", json!(["opus"]), "", "String"),
            ("permissions", json!("Bash"), "", "Object"),
            ("permissions.allow", json!("Bash"), "", "List"),
            ("permissions.allow", json!(["Bash", 5]), "[1]", "String"),
            // Taken as a list of one when it looks like a name, else the file
            // is gone: not worth telling apart.
            ("enabledMcpjsonServers", json!("name"), "", "List"),
            ("alwaysThinkingEnabled", json!("yes"), "", "Boolean"),
            (
                "permissions.disableBypassPermissionsMode",
                json!(true),
                "",
                "\"disable\"",
            ),
            ("skillListingMaxDescChars", json!(0), "", "Integer ≥ 1"),
            ("skillListingMaxDescChars", json!(1.5), "", "Integer ≥ 1"),
            ("skillListingMaxDescChars", json!(1e300), "", "Integer ≥ 1"),
            (
                "skillListingBudgetFraction",
                json!(0),
                "",
                "Number > 0, ≤ 1",
            ),
            ("feedbackSurveyRate", json!(-1), "", "Number ≥ 0, ≤ 1"),
            (
                "sandbox",
                json!({ "network": { "allowedDomains": ["a", 1] } }),
                "network.allowedDomains[1]",
                "String",
            ),
            ("spinnerVerbs", json!({ "mode": "append" }), "verbs", "List"),
            (
                "sandbox",
                json!({ "credentials": { "envVars": [{ "name": "A B", "mode": "deny" }] } }),
                "credentials.envVars[0].name",
                "VariableName",
            ),
            (
                "sandbox",
                json!({ "credentials": { "files": [{ "path": "", "mode": "deny" }] } }),
                "credentials.files[0].path",
                "NonEmpty",
            ),
            // An optional key may be missing, not null.
            (
                "remote",
                json!({ "defaultEnvironmentId": null }),
                "defaultEnvironmentId",
                "String",
            ),
        ] {
            assert_eq!(
                said(path, value.clone()),
                wrong(at, expected),
                "{path}: {value}"
            );
        }
    }

    /// Of several forms, the one the value comes closest to is named.
    #[test]
    fn the_nearest_of_several_forms_is_named() {
        assert_eq!(said("attribution", json!(5)), wrong("", "Boolean | Object"));
        assert_eq!(
            said("attribution", json!({ "commit": 5 })),
            wrong("commit", "String")
        );
        assert_eq!(
            said("enabledPlugins", json!({ "a@b": [1] })),
            wrong("a@b[0]", "String")
        );
        assert_eq!(
            said("enabledPlugins", json!({ "a@b": 1 })),
            wrong("a@b", "List | Boolean")
        );
    }

    #[test]
    fn what_cannot_be_checked_is_not_passed() {
        assert_eq!(
            said("strictKnownMarketplaces", json!([{ "source": "github" }])),
            wrong("[0]", "")
        );
        assert_eq!(said("strictKnownMarketplaces", json!(5)), wrong("", "List"));
    }
}
