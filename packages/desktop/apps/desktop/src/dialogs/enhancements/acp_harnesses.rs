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
#[cfg(not(target_arch = "wasm32"))]
use opencode_kit::model::{PluginInfo, PluginSource, PluginState};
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
#[cfg(not(target_arch = "wasm32"))]
const LOAD_RETRIES: usize = 5;
#[cfg(not(target_arch = "wasm32"))]
const LOAD_RETRY_DELAY: Duration = Duration::from_millis(800);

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

/// Tells that a coding agent's CLI has no login. It stays longer than a plain notice, to leave
/// time to read the command.
#[cfg(not(target_arch = "wasm32"))]
fn ask_for_login(s: &mut App, title: String, next: String) {
    let entry = crate::status_toast::Entry { next: Some(next), ..crate::status_toast::Entry::new(title, None, false) };
    crate::status_toast::show(s, entry, Some(20.0));
}

/// A run failed. If that is as its agent has no login, says so in this window too: the system's
/// notification is only for a window that isn't in front.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn run_failed(s: &mut App, session: &str, error: &Value) {
    // How the plugin puts it (`LoginRequired`). A provider's own login has other words.
    const ASKS: &str = " needs you to log in. ";
    let asked = (error["type"] == "provider.auth").then(|| error["message"].as_str()?.split_once(ASKS)).flatten();
    if let Some((agent, next)) = asked
        && s.tabs.iter().any(|tab| !tab.is_draft() && tab.id == session)
    {
        ask_for_login(s, format!("{agent}{}", ASKS.trim_end_matches(". ")), next.to_owned());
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
                    let before = std::mem::replace(&mut entry.state, next);
                    let told = |id: &str| before.harnesses.iter().any(|h| h.id == id && h.login.is_some());
                    let new = entry.state.harnesses.iter().filter(|h| h.enabled && h.installed && !told(&h.id));
                    let logins: Vec<_> = new.filter_map(|h| Some((h.name.clone(), h.login.clone()?))).collect();
                    slot.revision = slot.revision.wrapping_add(1);
                    for (name, login) in logins {
                        ask_for_login(s, format!("{name} needs you to log in"), format!("Run \"{login}\" in a terminal."));
                    }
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
            let res = save_config(client.as_ref(), is_local, payload, Some((hid.as_str(), enabled)), None, None);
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
            let res = save_config(client.as_ref(), is_local, payload, None, Some(mode), None);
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

pub fn set_auto_approve(s: &mut App, server_key: &ServerKey, allow: bool, tx: &mut Tx) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&ACP_HARNESSES);
        let entry = slot.by_server.entry(server_key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.state.saving = true;
        entry.state.error = None;
        entry.state.auto_approve = allow;
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };
    tx.instant();

    let (client, is_local) = resolve_server(s, server_key).unwrap_or((None, false));
    let key = server_key.clone();
    let deliver = s.deliverer();

    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("acp-harnesses-approve".to_owned()).spawn(move || {
            let payload = json!({ "autoApprove": allow });
            let res = save_config(client.as_ref(), is_local, payload, None, None, Some(allow));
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

/// Why the plugin's RPC gave no usable answer.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, PartialEq, Eq)]
enum RpcFailure {
    NotConnected,
    Unreachable(String),
    /// The plugin isn't installed, or a cold server is still loading it.
    NotLoaded,
    Failed(String),
}

/// Calls the plugin's RPC. The server wraps both directions: `{ "input": … }` in, `{ "output": … }` out
/// (`packages/protocol/src/groups/rpc.ts`).
#[cfg(not(target_arch = "wasm32"))]
fn call(client: Option<&Server>, path: &str, input: &Value) -> Result<AcpHarnessesState, RpcFailure> {
    let Some(srv) = client else {
        return Err(RpcFailure::NotConnected);
    };
    let (status, body, text) = opencode_kit::async_task::block_on_fast(srv.plugin_request(
        "POST",
        path,
        Some(json!({ "input": input })),
        None,
        &[],
        Some(RPC_TIMEOUT),
    ))
    .map_err(RpcFailure::Unreachable)?;
    read_response(status, body.as_ref(), &text)
}

#[cfg(not(target_arch = "wasm32"))]
fn read_response(status: u16, body: Option<&Value>, text: &str) -> Result<AcpHarnessesState, RpcFailure> {
    if (200..300).contains(&status) {
        return body
            .and_then(|val| val.get("output"))
            .and_then(parse_status_value)
            .ok_or_else(|| RpcFailure::Failed("The server sent an unexpected answer.".to_owned()));
    }
    let field = |name: &str| body.and_then(|val| val.get(name)).and_then(Value::as_str);
    if status == 404 || field("type") == Some("rpc.unavailable") {
        return Err(RpcFailure::NotLoaded);
    }
    let detail = field("message").unwrap_or(text).trim();
    if detail.is_empty() || detail.len() > 240 || detail.starts_with('<') {
        return Err(RpcFailure::Failed(format!("The server answered with HTTP {status}.")));
    }
    Err(RpcFailure::Failed(detail.to_owned()))
}

#[cfg(not(target_arch = "wasm32"))]
fn is_harness_plugin(plugin: &PluginInfo) -> bool {
    let named = |value: &str| value.contains("acp-harnesses");
    plugin.id.as_deref().is_some_and(named)
        || matches!(&plugin.source, PluginSource::Local { path } if named(path))
}

/// What to tell the user about a failure, naming the actual problem instead of always asking to install.
#[cfg(not(target_arch = "wasm32"))]
fn explain(client: Option<&Server>, failure: RpcFailure) -> String {
    match failure {
        RpcFailure::NotConnected => "This server is not connected.".to_owned(),
        RpcFailure::Unreachable(detail) => format!("Could not reach this server: {detail}"),
        RpcFailure::Failed(detail) => format!("The external coding agents plugin reported a problem: {detail}"),
        RpcFailure::NotLoaded => {
            let plugins = client
                .and_then(|srv| opencode_kit::async_task::block_on_fast(srv.list_plugins(None)).ok())
                .and_then(|endpoint| endpoint.into_option());
            match plugins {
                Some(list) if list.iter().any(is_harness_plugin) => {
                    // The installer writes two copies and the server refuses the second, so that error says nothing.
                    let error = list.iter().filter(|p| is_harness_plugin(p)).find_map(|p| match &p.state {
                        PluginState::Failed { error, .. } if !error.contains("Duplicate plugin") => Some(error),
                        _ => None,
                    });
                    if let Some(error) = error {
                        return format!("The external coding agents plugin could not start on this server: {error}");
                    }
                    "The external coding agents plugin is installed on this server but has not started. Restart OpenCode on the server, then check again.".to_owned()
                }
                Some(_) => "Install the enhancement plugins on this server to manage external coding agents.".to_owned(),
                None => "Could not check which plugins this server has. Update OpenCode on the server, then check again.".to_owned(),
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_status_value(data: &Value) -> Option<AcpHarnessesState> {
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
        let login = item.get("login").and_then(Value::as_str).map(str::to_owned);
        harnesses.push(AcpHarnessEntry { id: id.to_owned(), name, subscription, installed, enabled, login });
    }
    let browser_mode = data
        .get("config")
        .and_then(|c| c.get("browserMode"))
        .and_then(Value::as_str)
        .map(AcpBrowserMode::from_str)
        .unwrap_or_default();
    let auto_approve =
        data.get("config").and_then(|c| c.get("autoApprove")).and_then(Value::as_bool).unwrap_or(false);
    Some(AcpHarnessesState { loading: false, saving: false, browser_mode, auto_approve, harnesses, error: None })
}

#[cfg(not(target_arch = "wasm32"))]
fn fetch_status(client: Option<&Server>, is_local: bool) -> AcpHarnessesState {
    // Servers load plugins in the background and answer "unavailable" until then, so a cold one gets a few tries.
    let mut result = call(client, RPC_STATUS_PATH, &json!({}));
    for _ in 0..LOAD_RETRIES {
        if is_local || result != Err(RpcFailure::NotLoaded) {
            break;
        }
        std::thread::sleep(LOAD_RETRY_DELAY);
        result = call(client, RPC_STATUS_PATH, &json!({}));
    }
    let failure = match result {
        Ok(state) => return state,
        Err(failure) => failure,
    };

    if is_local {
        return probe_local_fallback();
    }

    AcpHarnessesState {
        loading: false,
        saving: false,
        browser_mode: AcpBrowserMode::Core,
        auto_approve: false,
        harnesses: default_harnesses(),
        error: Some(explain(client, failure)),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn save_config(
    client: Option<&Server>,
    is_local: bool,
    payload: Value,
    toggle: Option<(&str, bool)>,
    browser_mode: Option<AcpBrowserMode>,
    auto_approve: Option<bool>,
) -> Result<AcpHarnessesState, String> {
    let failure = match call(client, RPC_SET_CONFIG_PATH, &payload) {
        Ok(state) => return Ok(state),
        Err(failure) => failure,
    };

    if is_local {
        return save_local_fallback(toggle, browser_mode, auto_approve);
    }

    Err(explain(client, failure))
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

    let auto_approve = cfg.get("autoApprove").and_then(Value::as_bool).unwrap_or(false);
    AcpHarnessesState { loading: false, saving: false, browser_mode, auto_approve, harnesses, error: None }
}

#[cfg(not(target_arch = "wasm32"))]
fn save_local_fallback(
    toggle: Option<(&str, bool)>,
    browser_mode: Option<AcpBrowserMode>,
    auto_approve: Option<bool>,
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
    if let Some(allow) = auto_approve {
        cfg["autoApprove"] = Value::Bool(allow);
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Could not create config directory: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&cfg).map_err(|e| format!("Could not serialize config: {e}"))?;
    std::fs::write(&path, format!("{body}\n")).map_err(|e| format!("Could not save config: {e}"))?;
    Ok(probe_local_fallback())
}
