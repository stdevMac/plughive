//! Where the app keeps its files, and the small app-config.json.
//!
//! Normal run (app config and logs come from Tauri's per-OS app folders;
//! daemon state lives in ~/.plughive so the Desktop App and CLI share one home):
//!   data     macOS   ~/Library/Application Support/<bundle id>/
//!            Windows %APPDATA%\<bundle id>\
//!            Linux   $XDG_DATA_HOME/<bundle id>/ (~/.local/share/...)
//!            app-config.json   port, first-run flag, window geometry
//!   daemon   ~/.plughive       PLUGHIVE_ROOT (admin-token, db, artifacts, ...)
//!   logs     macOS ~/Library/Logs/<bundle id>/; Windows and Linux a logs
//!            folder under the local app data folder (app.log, daemon.log, rotated)
//!   clients  the user's home (Claude, Cursor, VS Code, Windsurf, Codex, Zed,
//!            OpenCode, Gemini CLI, Antigravity, Hermes configs)
//!
//! Test run (`PLUGHIVE_APP_HOME=<dir>` in the app's environment): data goes to
//! <dir>/data (and daemon root to <dir>/data/daemon), logs to <dir>/logs and
//! client configs are written under <dir>/home, so a test never touches the
//! real home, ~/.plughive, or the real app data.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub log_dir: PathBuf,
    /// Home directory whose client configs "Connect a client" edits.
    pub clients_home: PathBuf,
    /// Set when PLUGHIVE_APP_HOME redirected everything (test run).
    pub test_home: Option<PathBuf>,
}

impl AppPaths {
    pub fn resolve(default_data: PathBuf, default_logs: PathBuf) -> Self {
        let app_home = std::env::var("PLUGHIVE_APP_HOME").ok();
        let user_home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
        Self::resolve_with(default_data, default_logs, app_home.as_deref(), user_home)
    }

    pub fn resolve_with(default_data: PathBuf, default_logs: PathBuf, app_home: Option<&str>, user_home: PathBuf) -> Self {
        match app_home {
            Some(v) if !v.trim().is_empty() && Path::new(v).is_absolute() => {
                let base = PathBuf::from(v);
                Self {
                    data_dir: base.join("data"),
                    log_dir: base.join("logs"),
                    clients_home: base.join("home"),
                    test_home: Some(base),
                }
            }
            _ => Self {
                data_dir: default_data,
                log_dir: default_logs,
                clients_home: user_home,
                test_home: None,
            },
        }
    }

    pub fn daemon_root(&self) -> PathBuf {
        if self.test_home.is_some() {
            self.data_dir.join("daemon")
        } else {
            self.clients_home.join(".plughive")
        }
    }

    pub fn config_file(&self) -> PathBuf {
        self.data_dir.join("app-config.json")
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Geometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    /// Loopback port the daemon listens on. 0 until the first start picks one.
    pub port: u16,
    pub first_run_done: bool,
    pub window: Option<Geometry>,
}

impl AppConfig {
    pub fn load(path: &Path) -> Self {
        fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// Atomic write (temp file + rename), mode 0600 on macOS and Linux. On
    /// Windows the file inherits the per-user ACL of the app data folder.
    /// The temp file has an unguessable name and is created new, so nothing
    /// planted in the folder (a symlink, another file) is ever written to.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let dir = path.parent().ok_or_else(|| std::io::Error::other("no parent"))?;
        fs::create_dir_all(dir)?;
        let body = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        let (tmp, mut f) = create_temp(dir)?;
        let written = f.write_all(&body).and_then(|()| f.write_all(b"\n")).and_then(|()| f.sync_all());
        drop(f);
        if let Err(e) = written.and_then(|()| fs::rename(&tmp, path)) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        Ok(())
    }
}

/// A new, owner-only temp file in `dir` with a random name.
fn create_temp(dir: &Path) -> std::io::Result<(PathBuf, fs::File)> {
    use std::hash::{BuildHasher, Hasher};
    let mut last = None;
    for attempt in 0u32..8 {
        // RandomState is seeded from the OS's random source.
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u32(std::process::id());
        h.write_u32(attempt);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
        let tmp = dir.join(format!(".app-config.{:016x}.tmp", h.finish()));
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&tmp) {
            Ok(f) => return Ok((tmp, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("could not create a temp file")))
}

#[cfg(test)]
mod tests {
    use super::{AppConfig, AppPaths};
    use std::path::PathBuf;

    #[test]
    fn default_daemon_root_uses_user_plughive_home() {
        let data = PathBuf::from("/app/data");
        let logs = PathBuf::from("/app/logs");
        let home = PathBuf::from("/Users/alice");
        let paths = AppPaths::resolve_with(data.clone(), logs.clone(), None, home.clone());
        assert_eq!(paths.data_dir, data);
        assert_eq!(paths.log_dir, logs);
        assert_eq!(paths.clients_home, home);
        assert_eq!(paths.test_home, None);
        assert_eq!(paths.daemon_root(), PathBuf::from("/Users/alice/.plughive"));
        assert_eq!(paths.config_file(), PathBuf::from("/app/data/app-config.json"));
    }

    #[test]
    fn app_home_override_isolates_daemon_root_and_clients_home() {
        let data = PathBuf::from("/app/data");
        let logs = PathBuf::from("/app/logs");
        let home = PathBuf::from("/Users/alice");
        let sandbox = std::env::temp_dir().join("plughive-test-sandbox");
        let sandbox_str = sandbox.to_string_lossy().into_owned();
        let paths = AppPaths::resolve_with(data.clone(), logs.clone(), Some(&sandbox_str), home.clone());
        assert_eq!(paths.data_dir, sandbox.join("data"));
        assert_eq!(paths.log_dir, sandbox.join("logs"));
        assert_eq!(paths.clients_home, sandbox.join("home"));
        assert_eq!(paths.test_home, Some(sandbox.clone()));
        assert_eq!(paths.daemon_root(), sandbox.join("data").join("daemon"));
        assert_ne!(paths.daemon_root(), home.join(".plughive"));

        // Relative or empty PLUGHIVE_APP_HOME is ignored and falls back to normal paths.
        let rel = AppPaths::resolve_with(data.clone(), logs.clone(), Some("relative/dir"), home.clone());
        assert_eq!(rel.test_home, None);
        assert_eq!(rel.daemon_root(), home.join(".plughive"));
        let blank = AppPaths::resolve_with(data, logs, Some("   "), home.clone());
        assert_eq!(blank.test_home, None);
        assert_eq!(blank.daemon_root(), home.join(".plughive"));
    }

    #[cfg(unix)]
    #[test]
    fn save_never_writes_through_a_planted_temp_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("plughive-config-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim");
        std::fs::write(&victim, "keep").unwrap();
        // The name older versions used: pid-based, so guessable.
        std::os::unix::fs::symlink(&victim, dir.join(format!(".app-config.{}.tmp", std::process::id()))).unwrap();
        let path = dir.join("app-config.json");
        std::fs::write(&path, "{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        let cfg = AppConfig { port: 4242, ..Default::default() };
        cfg.save(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        assert_eq!(AppConfig::load(&path).port, 4242);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_file() && !e.path().is_symlink() && e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(left.is_empty(), "temp files left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
