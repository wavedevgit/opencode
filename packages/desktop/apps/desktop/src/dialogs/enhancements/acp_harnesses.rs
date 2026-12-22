//! Per-server External ACP Harnesses status & configuration (`StateSlots`), backed by
//! the standalone `opencode-acp-harnesses` server plugin (`POST /api/rpc/acp-harnesses/*`).
//!
//! When running against a local server where the plugin has not been reloaded yet, falls back
//! to local `PATH` CLI detection and `~/.config/opencode/acp-harnesses.json` so Settings stays
//! immediately accurate and editable.

use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use opencode_feature_settings::pages::acp_harnesses::{
    AcpBrowserMode, AcpHarnessEntry, AcpHarnessesState, default_harnesses,
};
use opencode_kernel::{AppFeedback as _, KernelBuilder, Slot};
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use rune::Tx;
#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};

use crate::App;

#[cfg(not(target_arch = "wasm32"))]
const RPC_STATUS_PATH: &str = "/api/rpc/acp-harnesses/status";
#[cfg(not(target_arch = "wasm32"))]
const RPC_SET_CONFIG_PATH: &str = "/api/rpc/acp-harnesses/setConfig";
#[cfg(not(target_arch = "wasm32"))]
const RPC_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Default)]
struct ServerEntry {
    state: AcpHarnessesState,
    generation: u64,
}

#[derive(Default)]
struct AcpHarnessesSlot {
    by_server: HashMap<ServerKey, ServerEntry>,
    revision: u64,
}

static ACP_HARNESSES: Slot<AcpHarnessesSlot> = Slot::new();

pub fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&ACP_HARNESSES);
}

pub fn revision(s: &App) -> u64 {
    s.kernel.slots.get(&ACP_HARNESSES).revision
}

pub fn state(s: &App, server: &ServerKey) -> AcpHarnessesState {
    s.kernel
        .slots
        .get(&ACP_HARNESSES)
        .by_server
        .get(server)
        .map(|e| e.state.clone())
        .unwrap_or_default()
}

fn resolve_server(s: &App, key: &ServerKey) -> Option<(Option<Server>, bool)> {
    if let Some(entry) = crate::servers::registry::visible(s).into_iter().find(|e| e.key() == *key) {
        let is_local = entry.conn.is_local_builtin();
        let client = crate::servers::registry::server_for(&entry.conn);
        return Some((client, is_local));
    }
    if *key == *crate::servers::runtime::active(s) || key.as_str() == "local" {
        return Some((s.live_server_cloned(), true));
    }
    None
}

pub fn refresh_all(s: &mut App) {
    let keys: Vec<ServerKey> = crate::servers::registry::visible(s).into_iter().map(|e| e.key()).collect();
    if keys.is_empty() {
        let active = crate::servers::runtime::active(s).clone();
        refresh_one(s, &active);
        return;
    }
    for key in keys {
        refresh_one(s, &key);
    }
}

pub fn refresh_one(s: &mut App, server_key: &ServerKey) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
        let entry = slot.by_server.entry(server_key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.state.loading = true;
        entry.state.error = None;
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };

    let (client, is_local) = resolve_server(s, server_key).unwrap_or((None, false));
    let key = server_key.clone();
    let deliver = s.deliverer();

    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("acp-harnesses-probe".to_owned()).spawn(move || {
            let next = fetch_status(client.as_ref(), is_local);
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.generation == generation
                {
                    entry.state = next;
                    slot.revision = slot.revision.wrapping_add(1);
                    tx.instant();
                }
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, is_local, key, deliver, generation);
    }
}

pub fn set_enabled(s: &mut App, server_key: &ServerKey, harness_id: &str, enabled: bool, tx: &mut Tx) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
        let entry = slot.by_server.entry(server_key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.state.saving = true;
        entry.state.error = None;
        for h in &mut entry.state.harnesses {
            if h.id == harness_id {
                h.enabled = enabled;
            }
        }
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };
    tx.instant();

    let (client, is_local) = resolve_server(s, server_key).unwrap_or((None, false));
    let key = server_key.clone();
    let hid = harness_id.to_owned();
    let deliver = s.deliverer();

    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("acp-harnesses-save".to_owned()).spawn(move || {
            let payload = json!({ "harnessId": hid, "enabled": enabled });
            let res = save_config(client.as_ref(), is_local, payload, Some((hid.as_str(), enabled)), None);
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                apply_save_result(s, &key, generation, res, tx);
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, is_local, key, hid, deliver, generation);
    }
}

pub fn set_browser_mode(s: &mut App, server_key: &ServerKey, mode: AcpBrowserMode, tx: &mut Tx) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
        let entry = slot.by_server.entry(server_key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.state.saving = true;
        entry.state.error = None;
        entry.state.browser_mode = mode;
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };
    tx.instant();

    let (client, is_local) = resolve_server(s, server_key).unwrap_or((None, false));
    let key = server_key.clone();
    let deliver = s.deliverer();

    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("acp-harnesses-browser".to_owned()).spawn(move || {
            let payload = json!({ "browserMode": mode.as_str() });
            let res = save_config(client.as_ref(), is_local, payload, None, Some(mode));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                apply_save_result(s, &key, generation, res, tx);
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, is_local, key, deliver, generation);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn apply_save_result(
    s: &mut App,
    key: &ServerKey,
    generation: u64,
    res: Result<AcpHarnessesState, String>,
    tx: &mut Tx,
) {
    let mut toast_err = None;
    {
        let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
        if let Some(entry) = slot.by_server.get_mut(key)
            && entry.generation == generation
        {
            entry.state.saving = false;
            match res {
                Ok(next) => entry.state = next,
                Err(err) => {
                    entry.state.error = Some(err.clone());
                    toast_err = Some(err);
                }
            }
            slot.revision = slot.revision.wrapping_add(1);
            tx.instant();
        }
    }
    if let Some(err) = toast_err {
        s.toast_fail("Could not update coding agent settings".to_owned(), err);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_status_value(val: &Value) -> Option<AcpHarnessesState> {
    let data = val.get("data").unwrap_or(val);
    let raw_harnesses = data.get("harnesses").and_then(Value::as_array)?;
    let mut harnesses = Vec::with_capacity(raw_harnesses.len());
    for item in raw_harnesses {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let name = item.get("name").and_then(Value::as_str).unwrap_or(id).to_owned();
        let subscription = item.get("subscription").and_then(Value::as_str).unwrap_or("").to_owned();
        let installed = item.get("installed").and_then(Value::as_bool).unwrap_or(false);
        let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        harnesses.push(AcpHarnessEntry { id: id.to_owned(), name, subscription, installed, enabled });
    }
    let browser_mode = data
        .get("config")
        .and_then(|c| c.get("browserMode"))
        .and_then(Value::as_str)
        .map(AcpBrowserMode::from_str)
        .unwrap_or_default();
    Some(AcpHarnessesState { loading: false, saving: false, browser_mode, harnesses, error: None })
}

#[cfg(not(target_arch = "wasm32"))]
fn fetch_status(client: Option<&Server>, is_local: bool) -> AcpHarnessesState {
    if let Some(srv) = client
        && let Ok((status, Some(val), _)) = opencode_kit::async_task::block_on_fast(srv.plugin_request(
            "POST",
            RPC_STATUS_PATH,
            Some(json!({})),
            None,
            &[],
            Some(RPC_TIMEOUT),
        ))
        && (200..300).contains(&status)
        && let Some(parsed) = parse_status_value(&val)
    {
        return parsed;
    }

    if is_local {
        return probe_local_fallback();
    }

    AcpHarnessesState {
        loading: false,
        saving: false,
        browser_mode: AcpBrowserMode::Core,
        harnesses: default_harnesses(),
        error: Some("Install the enhancement plugins on this server to manage external coding agents.".to_owned()),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn save_config(
    client: Option<&Server>,
    is_local: bool,
    payload: Value,
    toggle: Option<(&str, bool)>,
    browser_mode: Option<AcpBrowserMode>,
) -> Result<AcpHarnessesState, String> {
    if let Some(srv) = client
        && let Ok((status, Some(val), _)) = opencode_kit::async_task::block_on_fast(srv.plugin_request(
            "POST",
            RPC_SET_CONFIG_PATH,
            Some(payload),
            None,
            &[],
            Some(RPC_TIMEOUT),
        ))
        && (200..300).contains(&status)
        && let Some(parsed) = parse_status_value(&val)
    {
        return Ok(parsed);
    }

    if is_local {
        return save_local_fallback(toggle, browser_mode);
    }

    Err("The external coding agents plugin is not active on this server yet.".to_owned())
}

#[cfg(not(target_arch = "wasm32"))]
fn local_config_path() -> Option<std::path::PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Some(std::path::PathBuf::from(xdg).join("opencode").join("acp-harnesses.json"));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(std::path::PathBuf::from(home).join(".config").join("opencode").join("acp-harnesses.json"))
}

#[cfg(not(target_arch = "wasm32"))]
fn binary_on_path(cmds: &[&str]) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        for cmd in cmds {
            let candidate = dir.join(cmd);
            if candidate.is_file() {
                return true;
            }
            #[cfg(windows)]
            {
                for ext in [".exe", ".cmd", ".bat"] {
                    if dir.join(format!("{cmd}{ext}")).is_file() {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(not(target_arch = "wasm32"))]
fn probe_local_fallback() -> AcpHarnessesState {
    let cfg: Value = local_config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| json!({}));

    let browser_mode = cfg
        .get("browserMode")
        .and_then(Value::as_str)
        .map(AcpBrowserMode::from_str)
        .unwrap_or_default();

    let mut harnesses = default_harnesses();
    for h in &mut harnesses {
        h.installed = match h.id.as_str() {
            "claude-code" => binary_on_path(&["npx", "claude-agent-acp"]),
            "agy" => binary_on_path(&["agy", "antigravity-acp"]),
            "cursor" => binary_on_path(&["agent"]),
            "kiro" => binary_on_path(&["kiro-cli"]),
            "junie" => binary_on_path(&["junie"]),
            _ => false,
        };
        if let Some(en) = cfg.get("enabled").and_then(|e| e.get(&h.id)).and_then(Value::as_bool) {
            h.enabled = en;
        }
    }

    AcpHarnessesState { loading: false, saving: false, browser_mode, harnesses, error: None }
}

#[cfg(not(target_arch = "wasm32"))]
fn save_local_fallback(
    toggle: Option<(&str, bool)>,
    browser_mode: Option<AcpBrowserMode>,
) -> Result<AcpHarnessesState, String> {
    let path = local_config_path().ok_or_else(|| "Could not resolve home directory.".to_owned())?;
    let mut cfg: Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));

    if let Some((hid, enabled)) = toggle {
        if !cfg.get("enabled").is_some_and(Value::is_object) {
            cfg["enabled"] = json!({});
        }
        cfg["enabled"][hid] = Value::Bool(enabled);
    }
    if let Some(mode) = browser_mode {
        cfg["browserMode"] = Value::String(mode.as_str().to_owned());
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Could not create config directory: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&cfg).map_err(|e| format!("Could not serialize config: {e}"))?;
    std::fs::write(&path, format!("{body}\n")).map_err(|e| format!("Could not save config: {e}"))?;
    Ok(probe_local_fallback())
}
