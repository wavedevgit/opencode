//! Multi-server enhancement plugin status probing and installation across all connected OpenCode servers.
//!
//! Local servers install directly to `~/.config/opencode/plugins/` and `~/.opencode/plugins/`.
//! Remote servers install via stock `POST /api/shell` so no custom server patches are required.

use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use opencode_feature_settings::pages::enhancements::{PonytailStatus, ServerEnhancementsState};
use opencode_kernel::{AppFeedback as _, KernelBuilder, Slot};
use opencode_kit::client::Server;
use opencode_kit::model::PluginInfo;
use opencode_kit::servers::ServerKey;
use rune::Tx;
#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};

use crate::App;

#[derive(Default)]
struct Entry {
    loading: bool,
    installing: bool,
    plugins: Option<Vec<PluginInfo>>,
    versions: Option<super::updates::Versions>,
    error: Option<String>,
    generation: u64,
    ponytail: PonytailStatus,
    ponytail_generation: u64,
}

#[derive(Default)]
struct ServersSlot {
    selected: Option<ServerKey>,
    by_server: HashMap<ServerKey, Entry>,
    revision: u64,
}

static SERVERS: Slot<ServersSlot> = Slot::new();

pub fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&SERVERS);
    super::updates::register(builder);
}

pub fn revision(s: &App) -> u64 {
    s.kernel.slots.get(&SERVERS).revision
}

pub fn selected(s: &App) -> Option<ServerKey> {
    s.kernel.slots.get(&SERVERS).selected.clone()
}

pub fn select(s: &mut App, key: &ServerKey, tx: &mut Tx) {
    let slot = s.kernel.slots.get_mut(&SERVERS);
    slot.selected = Some(key.clone());
    slot.revision = slot.revision.wrapping_add(1);
    tx.instant();
}

struct TargetServer {
    key: ServerKey,
    name: String,
    is_local: bool,
    client: Option<Server>,
}

fn connected_servers(s: &App) -> Vec<TargetServer> {
    let mut out = Vec::new();
    for entry in crate::servers::registry::visible(s) {
        let key = entry.key();
        let name = entry.name.clone();
        let is_local = entry.conn.is_local_builtin();
        let client = crate::servers::registry::server_for(&entry.conn);
        if client.is_some() || is_local {
            out.push(TargetServer { key, name, is_local, client });
        }
    }
    if out.is_empty()
        && let Some(client) = s.live_server_cloned()
    {
        let key = crate::servers::runtime::active(s).clone();
        out.push(TargetServer { key, name: "Local".to_owned(), is_local: true, client: Some(client) });
    }
    out
}

pub fn list(s: &App) -> Vec<ServerEnhancementsState> {
    let slot = s.kernel.slots.get(&SERVERS);
    let local_ponytail = super::ponytail::status(s);
    connected_servers(s)
        .into_iter()
        .map(|srv| {
            let entry = slot.by_server.get(&srv.key);
            let ponytail = if srv.is_local {
                local_ponytail.clone()
            } else {
                entry.map_or(PonytailStatus::Checking, |e| e.ponytail.clone())
            };
            ServerEnhancementsState {
                key: srv.key,
                name: srv.name,
                is_local: srv.is_local,
                loading: entry.is_some_and(|e| e.loading),
                installing: entry.is_some_and(|e| e.installing),
                plugins: entry.and_then(|e| e.plugins.clone()),
                versions: entry.and_then(|e| e.versions.clone()),
                error: entry.and_then(|e| e.error.clone()),
                ponytail,
            }
        })
        .collect()
}

pub fn refresh_all(s: &mut App) {
    let targets = connected_servers(s);
    for target in targets {
        refresh_target(s, target);
    }
    super::acp_harnesses::refresh_all(s);
}

pub fn refresh_one(s: &mut App, key: &ServerKey) {
    if let Some(target) = connected_servers(s).into_iter().find(|t| t.key == *key) {
        refresh_target(s, target);
    }
    super::acp_harnesses::refresh_one(s, key);
}

fn refresh_target(s: &mut App, target: TargetServer) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        let entry = slot.by_server.entry(target.key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.loading = true;
        entry.error = None;
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };
    let Some(client) = target.client else {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        if let Some(entry) = slot.by_server.get_mut(&target.key)
            && entry.generation == generation
        {
            entry.loading = false;
            entry.error = Some("Server is not connected.".to_owned());
            slot.revision = slot.revision.wrapping_add(1);
        }
        return;
    };
    let key = target.key;
    let is_local = target.is_local;
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("enhancements-probe".to_owned()).spawn(move || {
            let fetched = opencode_kit::async_task::block_on_fast(client.list_plugins(None))
                .ok()
                .and_then(|ep| ep.into_option());
            let remote_ponytail = if is_local {
                None
            } else {
                Some(opencode_kit::async_task::block_on_fast(probe_remote_ponytail(&client)))
            };
            let versions = opencode_kit::async_task::block_on_fast(super::updates::installed_on(&client));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                apply_probe(s, &key, generation, fetched, versions, remote_ponytail, tx);
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, key, is_local, deliver);
    }
}

fn apply_probe(
    s: &mut App,
    key: &ServerKey,
    generation: u64,
    fetched: Option<Vec<PluginInfo>>,
    versions: Option<super::updates::Versions>,
    remote_ponytail: Option<PonytailStatus>,
    tx: &mut Tx,
) {
    let slot = s.kernel.slots.get_mut(&SERVERS);
    if let Some(entry) = slot.by_server.get_mut(key)
        && entry.generation == generation
    {
        entry.loading = false;
        entry.versions = versions;
        match fetched {
            Some(list) => {
                entry.plugins = Some(list);
                entry.error = None;
            }
            None => {
                entry.error = Some("Could not fetch plugins from this server.".to_owned());
            }
        }
        if let Some(pt) = remote_ponytail
            && !matches!(entry.ponytail, PonytailStatus::Installing)
        {
            entry.ponytail = pt;
        }
        slot.revision = slot.revision.wrapping_add(1);
        tx.instant();
    }
}

pub fn recheck_ponytail_one(s: &mut App, key: &ServerKey, tx: &mut Tx) {
    let Some(target) = connected_servers(s).into_iter().find(|t| t.key == *key) else {
        return;
    };
    if target.is_local {
        super::ponytail::recheck(s, tx);
        return;
    }
    let generation = {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        let entry = slot.by_server.entry(target.key.clone()).or_default();
        entry.ponytail_generation = entry.ponytail_generation.wrapping_add(1);
        entry.ponytail = PonytailStatus::Checking;
        slot.revision = slot.revision.wrapping_add(1);
        entry.ponytail_generation
    };
    let Some(client) = target.client else {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        if let Some(entry) = slot.by_server.get_mut(&target.key) {
            entry.ponytail = PonytailStatus::Missing { error: Some("Server is not connected.".to_owned()) };
            slot.revision = slot.revision.wrapping_add(1);
        }
        return;
    };
    let key = target.key;
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("ponytail-remote-probe".to_owned()).spawn(move || {
            let status = opencode_kit::async_task::block_on_fast(probe_remote_ponytail(&client));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&SERVERS);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.ponytail_generation == generation
                {
                    entry.ponytail = status;
                    slot.revision = slot.revision.wrapping_add(1);
                    tx.instant();
                }
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, key, deliver, generation);
    }
}

pub fn install_ponytail_one(s: &mut App, key: &ServerKey, tx: &mut Tx) {
    let Some(target) = connected_servers(s).into_iter().find(|t| t.key == *key) else {
        return;
    };
    if target.is_local {
        super::ponytail::install(s, tx);
        return;
    }
    let generation = {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        let entry = slot.by_server.entry(target.key.clone()).or_default();
        entry.ponytail_generation = entry.ponytail_generation.wrapping_add(1);
        entry.ponytail = PonytailStatus::Installing;
        slot.revision = slot.revision.wrapping_add(1);
        entry.ponytail_generation
    };
    let Some(client) = target.client else {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        if let Some(entry) = slot.by_server.get_mut(&target.key) {
            entry.ponytail = PonytailStatus::Missing { error: Some("Server is not connected.".to_owned()) };
            slot.revision = slot.revision.wrapping_add(1);
        }
        return;
    };
    let key = target.key;
    let name = target.name;
    let active_dir = crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()));
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("ponytail-remote-install".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(install_remote_ponytail_via_shell(
                &client,
                active_dir.as_deref(),
            ));
            let next_status = match &res {
                Ok(path) => PonytailStatus::Installed(path.clone()),
                Err(err) => PonytailStatus::Missing { error: Some(err.clone()) },
            };
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&SERVERS);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.ponytail_generation == generation
                {
                    entry.ponytail = next_status;
                    slot.revision = slot.revision.wrapping_add(1);
                }
                match res {
                    Ok(path) => s.toast_succeed(format!("Ponytail installed on {name}"), format!("Installed at {path}.")),
                    Err(err) => s.toast_fail(format!("Ponytail install failed on {name}"), err),
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (client, key, name, active_dir, deliver, generation);
    }
}

pub fn install_all(s: &mut App) {
    let targets = connected_servers(s);
    for target in targets {
        install_target(s, target);
    }
}

pub fn install_one(s: &mut App, key: &ServerKey) {
    if let Some(target) = connected_servers(s).into_iter().find(|t| t.key == *key) {
        install_target(s, target);
    }
}

fn install_target(s: &mut App, target: TargetServer) {
    let generation = {
        let slot = s.kernel.slots.get_mut(&SERVERS);
        let entry = slot.by_server.entry(target.key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.installing = true;
        entry.error = None;
        slot.revision = slot.revision.wrapping_add(1);
        entry.generation
    };
    let key = target.key;
    let name = target.name;
    let is_local = target.is_local;
    let client = target.client;
    let active_dir = crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()));
    let deliver = s.deliverer();

    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("enhancements-install".to_owned()).spawn(move || {
            let install_res = if is_local {
                super::install_to_disk()
            } else if let Some(ref srv) = client {
                opencode_kit::async_task::block_on_fast(install_remote_via_shell(srv, active_dir.as_deref()))
            } else {
                Err("Server is not connected.".to_owned())
            };

            if install_res.is_ok() {
                std::thread::sleep(Duration::from_millis(650));
            }
            let fetched = client
                .as_ref()
                .and_then(|srv| opencode_kit::async_task::block_on_fast(srv.list_plugins(None)).ok())
                .and_then(|ep| ep.into_option());

            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&SERVERS);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.generation == generation
                {
                    entry.installing = false;
                    if let Some(list) = fetched {
                        entry.plugins = Some(list);
                    }
                    if let Err(ref err) = install_res {
                        entry.error = Some(err.clone());
                    } else {
                        entry.error = None;
                        entry.versions = Some(super::updates::just_installed());
                    }
                    slot.revision = slot.revision.wrapping_add(1);
                }
                if install_res.is_ok() {
                    super::acp_harnesses::refresh_one(s, &key);
                }
                let display_name = if name.trim().is_empty() { "This computer" } else { name.as_str() };
                match install_res {
                    Ok(label) => {
                        s.toast_succeed(
                            format!("Installed plugins on {display_name}"),
                            format!("Installed {label}."),
                        );
                    }
                    Err(err) => {
                        s.toast_fail(format!("Install failed on {display_name}"), err);
                    }
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (key, name, is_local, client, active_dir, deliver);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
async fn run_remote_shell(srv: &Server, dir: Option<&str>, script: String, timeout_ms: u64) -> Result<(), String> {
    let body = json!({
        "command": script,
        "timeout": timeout_ms,
    });
    let (status, json_body, text_body) = srv
        .plugin_request("POST", "/api/shell", Some(body), dir, &[], Some(Duration::from_secs(15)))
        .await
        .map_err(|e| format!("Could not start shell on remote server: {e}"))?;
    if !(200..300).contains(&status) {
        return Err(format!("Remote shell failed (HTTP {status}): {text_body}"));
    }
    let shell_id = json_body
        .as_ref()
        .and_then(|v| v.get("data").unwrap_or(v).get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "Remote shell response missing id".to_owned())?
        .to_owned();

    let poll_path = format!("/api/shell/{shell_id}");
    let mut exit_code: Option<i64> = None;
    for _ in 0..80 {
        if let Ok((st, Some(val), _)) =
            srv.plugin_request("GET", &poll_path, None, dir, &[], Some(Duration::from_secs(5))).await
            && (200..300).contains(&st)
        {
            let data = val.get("data").unwrap_or(&val);
            let state = data.get("status").and_then(Value::as_str).unwrap_or("");
            if state != "running" {
                exit_code = data.get("exit").and_then(Value::as_i64);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }

    let _ = srv.plugin_request("DELETE", &poll_path, None, dir, &[], Some(Duration::from_secs(5))).await;

    match exit_code {
        Some(0) => Ok(()),
        Some(code) => Err(format!("Remote command exited with code {code}")),
        None => Err("Timed out waiting for remote server command".to_owned()),
    }
}

#[cfg(not(target_arch = "wasm32"))]
async fn install_remote_via_shell(srv: &Server, dir: Option<&str>) -> Result<String, String> {
    // Keep every `sh -c` command well under Linux's 128 KiB `MAX_ARG_STRLEN` limit by creating
    // plugin directories first and writing each plugin in <= 36 KiB base64 chunks (a multiple of 4
    // so every chunk decodes independently without padding issues).
    const CHUNK_B64_BYTES: usize = 36_000;
    let init_script = String::from(
        "set -e; CFG=\"${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins\"; ALT=\"$HOME/.opencode/plugins\"; mkdir -p \"$CFG\" \"$ALT\"",
    );
    run_remote_shell(srv, dir, init_script, 15_000).await?;

    for (filename, source) in super::BUNDLED_PLUGINS {
        let legacy = format!("{}.js", filename.trim_end_matches(".ts"));
        let check_script = format!(
            "set -e; CFG=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/opencode/plugins\"; ALT=\"$HOME/.opencode/plugins\"; for D in \"$CFG\" \"$ALT\"; do if [ -f \"$D/{legacy}\" ]; then test ! -e \"$D/{legacy}.pre-typescript\"; fi; done"
        );
        run_remote_shell(srv, dir, check_script, 15_000).await?;
        let encoded = base64_encode(opencode_kit::plugin_install::stamped(filename, source).as_bytes());
        let bytes = encoded.as_bytes();
        for (idx, chunk) in bytes.chunks(CHUNK_B64_BYTES).enumerate() {
            let chunk_str = std::str::from_utf8(chunk).unwrap_or("");
            let redir = if idx == 0 { ">" } else { ">>" };
            let script = format!(
                "set -e; CFG=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/opencode/plugins\"; printf '%s' '{chunk_str}' | base64 -d {redir} \"$CFG/{filename}.installing\""
            );
            run_remote_shell(srv, dir, script, 15_000).await?;
        }
        let copy_script = format!(
            "set -e; CFG=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/opencode/plugins\"; ALT=\"$HOME/.opencode/plugins\"; cp \"$CFG/{filename}.installing\" \"$ALT/{filename}.installing\"; for D in \"$CFG\" \"$ALT\"; do mv \"$D/{filename}.installing\" \"$D/{filename}\"; if [ -f \"$D/{legacy}\" ]; then mv \"$D/{legacy}\" \"$D/{legacy}.pre-typescript\"; fi; done"
        );
        run_remote_shell(srv, dir, copy_script, 15_000).await?;
    }
    Ok(format!("{} plugins on remote server", super::BUNDLED_PLUGINS.len()))
}

#[cfg(not(target_arch = "wasm32"))]
async fn probe_remote_ponytail(srv: &Server) -> PonytailStatus {
    let Ok((status, Some(val), _)) =
        srv.plugin_request("GET", "/api/skill", None, None, &[], Some(Duration::from_secs(6))).await
    else {
        return PonytailStatus::Missing { error: None };
    };
    if !(200..300).contains(&status) {
        return PonytailStatus::Missing { error: None };
    }
    let items = val.get("data").and_then(Value::as_array).or_else(|| val.as_array());
    if let Some(list) = items {
        for item in list {
            let name = item
                .get("name")
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if name.eq_ignore_ascii_case("ponytail") {
                let location = item
                    .get("location")
                    .or_else(|| item.get("path"))
                    .and_then(Value::as_str)
                    .unwrap_or("Remote server skill")
                    .to_owned();
                return PonytailStatus::Installed(location);
            }
        }
    }
    PonytailStatus::Missing { error: None }
}

#[cfg(not(target_arch = "wasm32"))]
async fn install_remote_ponytail_via_shell(srv: &Server, dir: Option<&str>) -> Result<String, String> {
    let script = concat!(
        "set -e; ",
        "if command -v npx >/dev/null 2>&1 && npx -y skills add DietrichGebert/ponytail -g -y; then exit 0; fi; ",
        "mkdir -p \"$HOME/.agents/skills/ponytail\" \"$HOME/.opencode/skills/ponytail\"; ",
        "URL1=\"https://raw.githubusercontent.com/DietrichGebert/ponytail/main/SKILL.md\"; ",
        "URL2=\"https://raw.githubusercontent.com/DietrichGebert/ponytail/main/skills/ponytail/SKILL.md\"; ",
        "(curl -fsSL \"$URL1\" || curl -fsSL \"$URL2\") | tee \"$HOME/.agents/skills/ponytail/SKILL.md\" \"$HOME/.opencode/skills/ponytail/SKILL.md\" >/dev/null"
    )
    .to_owned();
    run_remote_shell(srv, dir, script, 45_000).await?;
    std::thread::sleep(Duration::from_millis(600));
    match probe_remote_ponytail(srv).await {
        PonytailStatus::Installed(path) => Ok(path),
        _ => Ok("~/.agents/skills/ponytail/SKILL.md".to_owned()),
    }
}
