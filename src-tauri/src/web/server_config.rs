//! `codeg-server` 启动时对端口和网页目录的校验（来源 ACanvasHERE/dodoer#2484）。
//!
//! 以前 `CODEG_PORT` 解析失败会悄悄用默认端口，`CODEG_STATIC_DIR` 没有
//! `index.html` 会悄悄换成 `./web` 或 `out/`，配错了很难查。现在在打开数据库、
//! 监听之前校验：任何一项不对就报出变量名、值和改法，由调用方以退出码 2 结束。
//!
//! 只读 `CODEG_*`：`COWORK_PORT`、`COWORK_LISTEN`、`COWORK_STATIC_DIR` 已经由
//! `cowork::init_process_env` 在更早的时候抄进来了。这里都是纯函数，取值函数
//! 由调用方给，测试不用改进程环境变量。

use std::path::{Path, PathBuf};

pub const PORT_VAR: &str = "CODEG_PORT";
pub const STATIC_DIR_VAR: &str = "CODEG_STATIC_DIR";

/// 一个设置了的变量：值去掉了首尾空白，且不为空。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setting {
    pub variable: &'static str,
    pub value: String,
}

impl Setting {
    /// 没设置或只有空白都算没设置，返回 `None`。
    pub fn read(variable: &'static str, lookup: &dyn Fn(&str) -> Option<String>) -> Option<Self> {
        let value = lookup(variable)?;
        let value = value.trim();
        if value.is_empty() {
            return None;
        }
        Some(Self {
            variable,
            value: value.to_string(),
        })
    }

    fn error(&self, problem: &str, fix: &str) -> SettingError {
        SettingError {
            variable: self.variable,
            value: self.value.clone(),
            problem: problem.to_string(),
            fix: fix.to_string(),
        }
    }
}

/// 某个变量的值不能用：`Display` 是 `{variable}={value}: {problem} {fix}`。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{variable}={value}: {problem} {fix}")]
pub struct SettingError {
    pub variable: &'static str,
    pub value: String,
    pub problem: String,
    pub fix: String,
}

/// 0–65535 的整数；`0` 表示由系统分配。
pub fn port(setting: &Setting) -> Result<u16, SettingError> {
    setting.value.parse::<u16>().map_err(|_| {
        setting.error(
            "is not a port number (a whole number from 0 to 65535).",
            "Set it to a port between 1 and 65535 (0 lets the system pick one), \
             or unset it to use the default port.",
        )
    })
}

/// 存在、是目录、里面有 `index.html` 的网页目录，原样返回。
pub fn static_dir(setting: &Setting) -> Result<PathBuf, SettingError> {
    const FIX: &str = "Point it at the unpacked web build (the directory that \
                       contains index.html), or unset it.";
    let dir = PathBuf::from(&setting.value);
    if !dir.exists() {
        return Err(setting.error("does not exist.", FIX));
    }
    if !dir.is_dir() {
        return Err(setting.error("is not a directory.", FIX));
    }
    if !Path::new(&dir).join("index.html").is_file() {
        return Err(setting.error("has no index.html.", FIX));
    }
    Ok(dir)
}

/// 校验过的启动配置；`None` 是没设置，由调用方按原来的默认处理。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StartupConfig {
    pub port: Option<u16>,
    pub static_dir: Option<PathBuf>,
}

impl StartupConfig {
    pub fn from_lookup(lookup: &dyn Fn(&str) -> Option<String>) -> Result<Self, SettingError> {
        let port = Setting::read(PORT_VAR, lookup)
            .map(|s| port(&s))
            .transpose()?;
        let static_dir = Setting::read(STATIC_DIR_VAR, lookup)
            .map(|s| static_dir(&s))
            .transpose()?;
        Ok(Self { port, static_dir })
    }

    pub fn from_env() -> Result<Self, SettingError> {
        Self::from_lookup(&|name| std::env::var(name).ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name| map.get(name).cloned()
    }

    fn port_setting(value: &str) -> Setting {
        Setting {
            variable: PORT_VAR,
            value: value.to_string(),
        }
    }

    fn dir_setting(dir: &Path) -> Setting {
        Setting {
            variable: STATIC_DIR_VAR,
            value: dir.to_string_lossy().into_owned(),
        }
    }

    #[test]
    fn port_accepts_whole_numbers_in_range() {
        assert_eq!(port(&port_setting("0")), Ok(0));
        assert_eq!(port(&port_setting("8080")), Ok(8080));
        assert_eq!(port(&port_setting("65535")), Ok(65535));
    }

    #[test]
    fn port_rejects_bad_values_with_the_variable_and_a_fix() {
        for bad in ["65536", "eighty", "-1", "80.0"] {
            let err = port(&port_setting(bad)).expect_err(bad);
            let text = err.to_string();
            assert!(
                text.starts_with(&format!("CODEG_PORT={bad}: ")),
                "unexpected text: {text}"
            );
            assert!(text.contains("unset it"), "no fix in: {text}");
            assert!(!text.contains("3080"), "mentions the default port: {text}");
        }
    }

    #[test]
    fn port_is_trimmed_and_blank_means_unset() {
        let cfg = StartupConfig::from_lookup(&lookup_of(&[(PORT_VAR, "  4000 \n")])).unwrap();
        assert_eq!(cfg.port, Some(4000));
        let cfg = StartupConfig::from_lookup(&lookup_of(&[(PORT_VAR, "   ")])).unwrap();
        assert_eq!(cfg.port, None);
        let cfg = StartupConfig::from_lookup(&lookup_of(&[])).unwrap();
        assert_eq!(cfg, StartupConfig::default());
    }

    #[test]
    fn from_lookup_reports_a_bad_port() {
        let err = StartupConfig::from_lookup(&lookup_of(&[(PORT_VAR, "65536")])).unwrap_err();
        assert_eq!(err.variable, PORT_VAR);
        assert_eq!(err.value, "65536");
    }

    #[test]
    fn static_dir_missing_is_reported() {
        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("nope");
        let err = static_dir(&dir_setting(&missing)).unwrap_err();
        assert!(err.to_string().contains("does not exist"), "{err}");
        assert!(err.to_string().starts_with("CODEG_STATIC_DIR="), "{err}");
    }

    #[test]
    fn static_dir_that_is_a_file_is_reported() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("index.html");
        std::fs::write(&file, "<html></html>").unwrap();
        let err = static_dir(&dir_setting(&file)).unwrap_err();
        assert!(err.to_string().contains("is not a directory"), "{err}");
    }

    #[test]
    fn static_dir_without_index_is_reported() {
        let root = tempfile::tempdir().unwrap();
        let err = static_dir(&dir_setting(root.path())).unwrap_err();
        assert!(err.to_string().contains("has no index.html"), "{err}");
    }

    #[test]
    fn static_dir_with_index_passes_and_blank_means_unset() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("index.html"), "<html></html>").unwrap();
        let raw = format!("  {}  ", root.path().display());
        let cfg =
            StartupConfig::from_lookup(&lookup_of(&[(STATIC_DIR_VAR, raw.as_str())])).unwrap();
        assert_eq!(cfg.static_dir.as_deref(), Some(root.path()));
        let cfg = StartupConfig::from_lookup(&lookup_of(&[(STATIC_DIR_VAR, " \t")])).unwrap();
        assert_eq!(cfg.static_dir, None);
    }
}
