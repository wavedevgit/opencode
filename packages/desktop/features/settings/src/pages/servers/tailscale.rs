//! Settings › Server › Remote access (Tailscale Serve via stock OpenCode plugin RPC):
//! explicit state machine, RPC client (`POST /api/rpc/tailscale/{status,expose}`), one-click
//! plugin installer, "Expose on Tailnet" toggle, MagicDNS URL with Copy button, and QR code.

use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{self, BODY_MED};
use rune::{Color, El, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, ControlSize};
use serde_json::{Value, json};

use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::{list, setting, switch};

const META: rune::TextStyle = rune::TextStyle::new(11.0, 440.0).lh(14.0);
const QR_CELL_PT: f32 = 4.0;
const PLUGIN_FILE_NAME: &str = "opencode-tailscale.js";
#[cfg(not(target_arch = "wasm32"))]
const PLUGIN_SOURCE: &str = include_str!("tailscale_plugin.js");

#[derive(Clone, Debug)]
pub struct QrCode {
    pub size: usize,
    pub rows: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Pairing {
    pub url: String,
    pub qr: QrCode,
}

#[derive(Clone, Debug)]
pub struct Status {
    pub installed: bool,
    pub running: bool,
    pub backend_state: String,
    pub magic_dns_url: Option<String>,
    pub tailnet_name: Option<String>,
    pub serving: bool,
    pub error: Option<String>,
    pub pairing: Option<Pairing>,
}

#[derive(Clone, Debug)]
pub enum FetchOutcome {
    Ready(Status),
    PluginMissing,
    Failed(String),
}

/// Explicit state machine for Tailscale plugin & Serve exposure.
#[derive(Clone, Debug, Default)]
pub enum State {
    #[default]
    Idle,
    Loading,
    PluginMissing,
    Installing,
    Ready(Status),
    Toggling {
        prev: Status,
        target: bool,
    },
    Failed(String),
}

pub enum Event {
    LoadRequested,
    Loaded(FetchOutcome),
    InstallRequested,
    ToggleRequested(bool),
    Toggled(Result<Status, String>),
}

pub enum Effect {
    None,
    FetchStatus,
    SetExpose(bool),
    ToastSuccess(String, String),
    ToastError(String),
}

pub fn step(state: &mut State, event: Event) -> Effect {
    match event {
        Event::LoadRequested => match state {
            State::Loading | State::Installing | State::Toggling { .. } => Effect::None,
            State::Idle | State::PluginMissing | State::Failed(_) => {
                *state = State::Loading;
                Effect::FetchStatus
            }
            State::Ready(_) => Effect::FetchStatus,
        },
        Event::Loaded(FetchOutcome::Ready(status)) => {
            if !matches!(state, State::Toggling { .. }) {
                *state = State::Ready(status);
            }
            Effect::None
        }
        Event::Loaded(FetchOutcome::PluginMissing) => {
            if !matches!(state, State::Toggling { .. }) {
                *state = State::PluginMissing;
            }
            Effect::None
        }
        Event::Loaded(FetchOutcome::Failed(err)) => {
            if !matches!(state, State::Ready(_) | State::Toggling { .. }) {
                *state = State::Failed(err);
            }
            Effect::None
        }
        Event::InstallRequested => {
            *state = State::Installing;
            Effect::None
        }
        Event::ToggleRequested(target) => {
            let State::Ready(prev) = state else {
                return Effect::None;
            };
            if !prev.running {
                return Effect::None;
            }
            let prev = prev.clone();
            *state = State::Toggling { prev, target };
            Effect::SetExpose(target)
        }
        Event::Toggled(Ok(status)) => {
            *state = State::Ready(status);
            Effect::None
        }
        Event::Toggled(Err(err)) => {
            if let State::Toggling { prev, .. } = state {
                let restored = prev.clone();
                *state = State::Ready(restored);
            } else {
                *state = State::Failed(err.clone());
            }
            Effect::ToastError(err)
        }
    }
}

pub fn dispatch(s: &mut dyn SettingsHost, key: &ServerKey, event: Event, tx: &mut Tx) {
    tx.instant();
    let entry = s.settings_pages_mut().servers.tailscale.entry(key.clone()).or_default();
    match step(entry, event) {
        Effect::None => {}
        Effect::FetchStatus => s.spawn_job(SettingsJob::ForServer {
            server: key.clone(),
            request: SettingsRequest::LoadTailscaleStatus { key: key.clone() },
        }),
        Effect::SetExpose(enabled) => s.spawn_job(SettingsJob::ForServer {
            server: key.clone(),
            request: SettingsRequest::SetTailscaleExpose { key: key.clone(), enabled },
        }),
        Effect::ToastSuccess(title, msg) => s.toast_succeed(title, msg),
        Effect::ToastError(err) => s.toast_fail("Tailscale".to_owned(), err),
    }
}

fn wire_message(err: &WireError) -> String {
    match &err.kind {
        WireKind::Status { message: Some(m), .. } if !m.is_empty() => m.clone(),
        _ => err.to_string(),
    }
}

fn is_plugin_missing(err: &WireError) -> bool {
    match &err.kind {
        WireKind::Status { status, message, .. } => {
            *status == 404
                || message.as_deref().is_some_and(|m| m.contains("rpc.unavailable") || m.contains("RPC is unavailable"))
        }
        _ => false,
    }
}

fn server_port(base: &str) -> Option<u16> {
    let (_, rest) = base.trim().split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let port_str = if let Some(after) = host_port.strip_prefix('[') {
        after.split_once("]:")?.1
    } else {
        host_port.rsplit_once(':')?.1
    };
    port_str.parse::<u16>().ok()
}

async fn issue_pairing_code(srv: &Server) -> Option<String> {
    let value = srv.write("POST", "/api/pair", None).await.ok()?;
    value.get("code").and_then(Value::as_str).map(str::to_owned)
}

async fn call_rpc(srv: &Server, method: &str, input: Value) -> Result<Value, WireError> {
    let path = format!("/api/rpc/tailscale/{method}");
    let raw = srv.write("POST", &path, Some(json!({ "input": input }))).await?;
    Ok(raw.get("output").cloned().unwrap_or(raw))
}

pub async fn fetch_status(srv: &Server) -> FetchOutcome {
    let port = server_port(&srv.base);
    let initial = match call_rpc(srv, "status", json!({ "port": port })).await {
        Ok(val) => val,
        Err(err) if is_plugin_missing(&err) => return FetchOutcome::PluginMissing,
        Err(err) => return FetchOutcome::Failed(wire_message(&err)),
    };
    let status = match parse_status_value(&initial) {
        Ok(st) => st,
        Err(err) => return FetchOutcome::Failed(err),
    };
    if status.serving && status.magic_dns_url.is_some()
        && let Some(code) = issue_pairing_code(srv).await
        && let Ok(with_pair) = call_rpc(srv, "status", json!({ "port": port, "pairingCode": code })).await
        && let Ok(enriched) = parse_status_value(&with_pair)
    {
        return FetchOutcome::Ready(enriched);
    }
    FetchOutcome::Ready(status)
}

pub async fn set_expose(srv: &Server, enabled: bool) -> Result<Status, String> {
    let port = server_port(&srv.base);
    let pairing_code = if enabled { issue_pairing_code(srv).await } else { None };
    let val = call_rpc(
        srv,
        "expose",
        json!({
            "enabled": enabled,
            "port": port,
            "pairingCode": pairing_code,
        }),
    )
    .await
    .map_err(|e| wire_message(&e))?;
    parse_status_value(&val)
}

#[cfg(not(target_arch = "wasm32"))]
fn install_plugin_files() -> Result<(), String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "Could not locate home directory".to_owned())?;
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let primary = xdg_config.join("opencode").join("plugins");
    std::fs::create_dir_all(&primary).map_err(|e| format!("Could not create {}: {e}", primary.display()))?;
    std::fs::write(primary.join(PLUGIN_FILE_NAME), PLUGIN_SOURCE)
        .map_err(|e| format!("Could not write plugin: {e}"))?;
    let secondary = home.join(".opencode").join("plugins");
    if std::fs::create_dir_all(&secondary).is_ok() {
        let _ = std::fs::write(secondary.join(PLUGIN_FILE_NAME), PLUGIN_SOURCE);
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn install_plugin_files() -> Result<(), String> {
    Err("Install the plugin on the machine running OpenCode.".to_owned())
}

fn install_plugin(s: &mut dyn SettingsHost, key: &ServerKey, tx: &mut Tx) {
    dispatch(s, key, Event::InstallRequested, tx);
    match install_plugin_files() {
        Ok(()) => {
            s.toast_succeed(
                "Tailscale plugin installed".to_owned(),
                "Reloading OpenCode plugins…".to_owned(),
            );
            s.spawn_job(SettingsJob::ForServer {
                server: key.clone(),
                request: SettingsRequest::LoadTailscaleStatus { key: key.clone() },
            });
        }
        Err(err) => {
            let entry = s.settings_pages_mut().servers.tailscale.entry(key.clone()).or_default();
            *entry = State::PluginMissing;
            s.toast_fail("Could not install plugin".to_owned(), err);
        }
    }
}

pub fn parse_status_value(value: &Value) -> Result<Status, String> {
    let obj = value.as_object().ok_or_else(|| "Unexpected Tailscale response".to_owned())?;
    let installed = obj.get("installed").and_then(Value::as_bool).unwrap_or(false);
    let running = obj.get("running").and_then(Value::as_bool).unwrap_or(false);
    let backend_state = obj.get("backendState").and_then(Value::as_str).unwrap_or("Unknown").to_owned();
    let magic_dns_url = obj.get("magicDnsUrl").and_then(Value::as_str).map(str::to_owned);
    let tailnet_name = obj.get("tailnetName").and_then(Value::as_str).map(str::to_owned);
    let serving = obj.get("serving").and_then(Value::as_bool).unwrap_or(false);
    let error = obj.get("error").and_then(Value::as_str).map(str::to_owned);
    let pairing = obj.get("pairing").and_then(parse_pairing);
    Ok(Status {
        installed,
        running,
        backend_state,
        magic_dns_url,
        tailnet_name,
        serving,
        error,
        pairing,
    })
}

fn parse_pairing(value: &Value) -> Option<Pairing> {
    let obj = value.as_object()?;
    let url = obj.get("url").and_then(Value::as_str)?.to_owned();
    let qr_obj = obj.get("qr").and_then(Value::as_object)?;
    let size = qr_obj.get("size").and_then(Value::as_u64)? as usize;
    let rows: Vec<String> = qr_obj
        .get("rows")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    if size == 0 || rows.len() != size {
        return None;
    }
    Some(Pairing { url, qr: QrCode { size, rows } })
}

fn copy_url(s: &mut dyn SettingsHost, url: &str, tx: &mut Tx) {
    tx.copy(url.to_owned());
    s.toast_succeed("Copied".to_owned(), url.to_owned());
}

fn qr_view(p: &Pal, qr: &QrCode) -> El {
    let rows = qr.rows.iter().map(|line| {
        let mut cells = Vec::new();
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let dark = bytes[i] == b'1';
            let start = i;
            while i < bytes.len() && (bytes[i] == b'1') == dark {
                i += 1;
            }
            let width = (i - start) as f32 * QR_CELL_PT;
            let cell = el().size(width, QR_CELL_PT);
            cells.push(if dark { cell.fill(Color::BLACK) } else { cell });
        }
        row().h(QR_CELL_PT).children(cells)
    });
    col()
        .key("settings-tailscale-qr")
        .padding(12.0)
        .radius(8.0)
        .fill(Color::WHITE)
        .box_shadow(Pal::ring_in(p.border_muted))
        .children(rows)
}

fn url_and_qr_row<H: SettingsHost + 'static>(p: &Pal, magic_dns_url: &str, pairing: Option<&Pairing>) -> El {
    let url_copy = magic_dns_url.to_owned();
    let copy_btn = widgets::button("Copy", ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(move |s: &mut H, tx: &mut Tx| copy_url(s, &url_copy, tx))
        .build(&kit(p))
        .key("settings-tailscale-copy-url");
    let url_bar = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text("Tailnet address").font(META).color(p.muted))
                .child(text(magic_dns_url.to_owned()).font(BODY_MED.lh(16.0)).color(p.text).truncate()),
        )
        .child(copy_btn);

    let mut body = col().key("settings-tailscale-details").w_full().py(16.0).gap(14.0).child(url_bar);
    if let Some(pair) = pairing {
        body = body.child(
            col()
                .gap(8.0)
                .items_start()
                .child(text("Scan on another device on your Tailnet to pair and connect.").font(META).color(p.muted))
                .child(qr_view(p, &pair.qr)),
        );
    }
    body
}

pub fn section<H: SettingsHost + 'static>(s: &H, p: &Pal, key: &ServerKey) -> El {
    let state = s.settings_pages().servers.tailscale.get(key).cloned().unwrap_or_default();
    if matches!(state, State::PluginMissing | State::Installing) {
        let server_key = key.clone();
        let installing = matches!(state, State::Installing);
        let control = if key.is_sidecar() && cfg!(not(target_arch = "wasm32")) {
            widgets::button(
                if installing { "Installing…" } else { "Install Tailscale plugin" },
                ButtonVariant::Neutral,
            )
            .control_size(ControlSize::Regular)
            .disabled(installing)
            .on_press(move |s: &mut H, tx: &mut Tx| install_plugin(s, &server_key, tx))
            .build(&kit(p))
            .key("settings-tailscale-install")
        } else {
            text("Not installed").font(META).color(p.muted)
        };
        let row = setting(
            p,
            "settings-tailscale-expose",
            "Expose on Tailnet",
            "Install the Tailscale plugin to share this server privately over your Tailnet.",
            control,
        );
        return super::super::section(
            p,
            "settings-server-tailscale",
            Some("Remote access"),
            list(p, "settings-server-tailscale-list", vec![row]),
        );
    }

    let (on, enabled, description, details) = match &state {
        State::Idle | State::Loading => (
            false,
            false,
            "Checking Tailscale availability on this device…".to_owned(),
            None,
        ),
        State::Failed(_) => (
            false,
            false,
            "Could not check Tailscale status on this server.".to_owned(),
            None,
        ),
        State::Ready(st) => {
            let desc = if !st.installed {
                "Install Tailscale on this device to reach OpenCode from your Tailnet.".to_owned()
            } else if !st.running {
                "Start Tailscale on this device to reach OpenCode from your Tailnet.".to_owned()
            } else if st.serving {
                "Reachable from your Tailnet over HTTPS.".to_owned()
            } else {
                "Share this server privately with your other Tailscale devices.".to_owned()
            };
            let det = if st.serving {
                st.magic_dns_url.as_ref().map(|url| (url.clone(), st.pairing.clone()))
            } else {
                None
            };
            (st.serving, st.running, desc, det)
        }
        State::Toggling { prev, target } => {
            let desc = if *target {
                "Enabling Tailnet access…".to_owned()
            } else {
                "Disabling Tailnet access…".to_owned()
            };
            let det = if prev.serving {
                prev.magic_dns_url.as_ref().map(|url| (url.clone(), prev.pairing.clone()))
            } else {
                None
            };
            (*target, false, desc, det)
        }
        State::PluginMissing | State::Installing => unreachable!(),
    };

    let server_key = key.clone();
    let next = !on;
    let mut toggle = switch(p, "settings-tailscale-expose-switch", on);
    if enabled {
        toggle = toggle.on_press(move |s: &mut H, tx: &mut Tx| {
            dispatch(s, &server_key, Event::ToggleRequested(next), tx);
        });
    } else {
        toggle = toggle.opacity(0.5);
    }

    let mut rows = vec![setting(
        p,
        "settings-tailscale-expose",
        "Expose on Tailnet",
        &description,
        toggle,
    )];
    if let Some((url, pairing)) = details {
        rows.push(url_and_qr_row::<H>(p, &url, pairing.as_ref()));
    }

    super::super::section(
        p,
        "settings-server-tailscale",
        Some("Remote access"),
        list(p, "settings-server-tailscale-list", rows),
    )
}
