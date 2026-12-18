//! Auto-resume at model limit reset: pairs the OpenCode server plugin (`auto-resume` RPC)
//! with the existing usage meter (`crate::dialogs::usage`) so a session can be armed to
//! automatically resume once its model limit window resets — even after the desktop app closes.

mod view;

use std::collections::HashMap;
use std::time::Duration;

use opencode_feature_settings::pages::usage::UsageWindow;
use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::model::ModelRef;
use opencode_kit::servers::ServerKey;
use rune::{Tracked, Tx};
use serde_json::{Value, json};

use crate::jobs::Apply;
use crate::pickers::PickerHost as _;
use crate::servers::runtime::same_peer_key;
use crate::{App, Route};

pub(crate) use view::bar;

const RPC_ID: &str = "auto-resume";
const RPC_TIMEOUT: Duration = Duration::from_secs(10);
const USAGE_SEED_COOLDOWN_MS: i64 = 120_000;
const NEAR_LIMIT_PERCENT: f32 = 95.0;
const MAX_CACHED_SESSIONS: usize = 64;
const POST_RESET_RESYNC_MS: i64 = 12_000;

#[cfg(not(target_arch = "wasm32"))]
const EMBEDDED_PLUGIN_JS: &str =
    include_str!("../../../../../../../plugins/auto-resume/opencode-auto-resume.js");

pub(crate) static AUTO_RESUME: Slot<AutoResumeSlot> = Slot::new();

#[derive(Clone, Debug, PartialEq)]
pub(super) struct LimitInfo {
    pub reset_at_ms: i64,
    pub percent: f32,
    pub limited: bool,
    pub window_label: String,
    pub provider: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum SessionState {
    #[default]
    Idle,
    Syncing {
        server: ServerKey,
    },
    Arming {
        server: ServerKey,
        reset_at_ms: i64,
    },
    Armed {
        server: ServerKey,
        reset_at_ms: i64,
        provider: Option<String>,
        resynced_past_reset: bool,
    },
    Cancelling {
        server: ServerKey,
        reset_at_ms: i64,
    },
    Error {
        server: ServerKey,
        message: String,
    },
}

enum Event {
    SyncStarted { server: ServerKey },
    SyncFinished { server: ServerKey, armed: Option<(i64, Option<String>)> },
    ArmStarted { server: ServerKey, reset_at_ms: i64 },
    ArmSucceeded { server: ServerKey, reset_at_ms: i64, provider: Option<String> },
    CancelStarted { server: ServerKey, reset_at_ms: i64 },
    CancelSucceeded,
    Failed { server: ServerKey, message: String },
    DismissError,
    ManualSend,
}

fn step(state: &mut SessionState, event: Event) {
    match event {
        Event::SyncStarted { server } => {
            if matches!(state, SessionState::Idle | SessionState::Error { .. }) {
                *state = SessionState::Syncing { server };
            }
        }
        Event::SyncFinished { server, armed } => match armed {
            Some((reset_at_ms, provider)) => {
                *state = SessionState::Armed {
                    server,
                    reset_at_ms,
                    provider,
                    resynced_past_reset: false,
                };
            }
            None => {
                if !matches!(state, SessionState::Arming { .. } | SessionState::Cancelling { .. }) {
                    *state = SessionState::Idle;
                }
            }
        },
        Event::ArmStarted { server, reset_at_ms } => {
            *state = SessionState::Arming { server, reset_at_ms };
        }
        Event::ArmSucceeded { server, reset_at_ms, provider } => {
            *state = SessionState::Armed {
                server,
                reset_at_ms,
                provider,
                resynced_past_reset: false,
            };
        }
        Event::CancelStarted { server, reset_at_ms } => {
            *state = SessionState::Cancelling { server, reset_at_ms };
        }
        Event::CancelSucceeded | Event::DismissError | Event::ManualSend => {
            *state = SessionState::Idle;
        }
        Event::Failed { server, message } => {
            *state = SessionState::Error { server, message };
        }
    }
}

#[derive(Default)]
pub struct AutoResumeSlot {
    sessions: HashMap<String, SessionState>,
    synced: Option<(ServerKey, String)>,
    usage_seeded: HashMap<ServerKey, i64>,
    fallback_reset: HashMap<String, (ServerKey, i64, Option<String>)>,
}

impl AutoResumeSlot {
    fn state(&self, session_id: &str) -> &SessionState {
        self.sessions.get(session_id).unwrap_or(&SessionState::Idle)
    }

    fn apply(&mut self, session_id: &str, event: Event) {
        let entry = self.sessions.entry(session_id.to_owned()).or_default();
        step(entry, event);
        if matches!(entry, SessionState::Idle) {
            self.sessions.remove(session_id);
        }
        if self.sessions.len() > MAX_CACHED_SESSIONS {
            self.sessions.retain(|_, v| !matches!(v, SessionState::Idle));
        }
    }
}

pub(super) fn session_state(s: &App, session_id: &str) -> SessionState {
    s.kernel.slots.get(&AUTO_RESUME).state(session_id).clone()
}

pub(super) fn model_for(s: &App, session_id: &str) -> Option<ModelRef> {
    if let Some(sel) = s.composer_ext.pickers.selections.get(session_id)
        && !sel.model.provider.is_empty()
    {
        return Some(sel.model.clone());
    }
    if let Some(info) = s.session_untracked(session_id)
        && let Some(m) = info.model.as_deref()
        && !m.provider.is_empty()
    {
        return Some(m.clone());
    }
    let active = s.checkout.active_untracked();
    if matches!(Tracked::untracked(&s.route), Route::Session { server, id } if id == session_id && same_peer_key(server, active))
    {
        let m = s.selection().model;
        if !m.provider.is_empty() {
            return Some(m);
        }
    }
    None
}

fn provider_family(raw: &str) -> &str {
    let lower = raw.trim();
    if lower.eq_ignore_ascii_case("anthropic") || lower.eq_ignore_ascii_case("claude") {
        return "anthropic";
    }
    if lower.eq_ignore_ascii_case("openai")
        || lower.eq_ignore_ascii_case("codex")
        || lower.eq_ignore_ascii_case("chatgpt")
    {
        return "openai";
    }
    if lower.eq_ignore_ascii_case("google") || lower.eq_ignore_ascii_case("gemini") {
        return "google";
    }
    if lower.eq_ignore_ascii_case("github-copilot") || lower.eq_ignore_ascii_case("copilot") {
        return "github-copilot";
    }
    if lower.eq_ignore_ascii_case("opencode") || lower.eq_ignore_ascii_case("go") {
        return "opencode";
    }
    lower
}

fn providers_match(session_provider: &str, account_provider: &str) -> bool {
    if session_provider.eq_ignore_ascii_case(account_provider) {
        return true;
    }
    let a = provider_family(session_provider);
    let b = provider_family(account_provider);
    a.eq_ignore_ascii_case(b)
}

fn pick_best_window<'a>(windows: &'a [UsageWindow], now_ms: i64) -> Option<&'a UsageWindow> {
    windows
        .iter()
        .filter(|w| !w.unlimited && (w.limited || w.percent >= NEAR_LIMIT_PERCENT))
        .filter(|w| w.resets_at_ms.is_some_and(|ts| ts > now_ms))
        .max_by(|a, b| {
            a.limited
                .cmp(&b.limited)
                .then_with(|| a.percent.total_cmp(&b.percent))
                .then_with(|| b.resets_at_ms.cmp(&a.resets_at_ms))
        })
}

pub(super) fn active_limit_window(s: &App, server: &ServerKey, session_id: &str) -> Option<LimitInfo> {
    let now_ms = crate::dialogs::usage::now_ms().max(s.now_minute_ms());
    let model = model_for(s, session_id);
    let snap = crate::dialogs::usage::snapshot(s, server);

    if let Some(ref m) = model {
        for entry in snap.accounts.values() {
            if !providers_match(&m.provider, &entry.usage.provider) {
                continue;
            }
            if let Some(win) = pick_best_window(&entry.usage.windows, now_ms)
                && let Some(reset_at_ms) = win.resets_at_ms
            {
                return Some(LimitInfo {
                    reset_at_ms,
                    percent: win.percent,
                    limited: win.limited,
                    window_label: win.label.clone(),
                    provider: entry.usage.provider.clone(),
                });
            }
        }
    }

    if let Some((srv, reset_at_ms, provider)) = s.kernel.slots.get(&AUTO_RESUME).fallback_reset.get(session_id)
        && same_peer_key(srv, server)
        && *reset_at_ms > now_ms
    {
        return Some(LimitInfo {
            reset_at_ms: *reset_at_ms,
            percent: 100.0,
            limited: true,
            window_label: "Rate limit".to_owned(),
            provider: provider.clone().unwrap_or_else(|| {
                model.map(|m| m.provider).unwrap_or_default()
            }),
        });
    }

    None
}

pub(crate) fn shown_for(s: &App, server: &ServerKey, session_id: &str) -> bool {
    let state = s.kernel.slots.get(&AUTO_RESUME).state(session_id);
    let state_visible = match state {
        SessionState::Arming { server: st, .. }
        | SessionState::Armed { server: st, .. }
        | SessionState::Cancelling { server: st, .. }
        | SessionState::Error { server: st, .. } => same_peer_key(st, server),
        SessionState::Idle | SessionState::Syncing { .. } => false,
    };
    state_visible || active_limit_window(s, server, session_id).is_some()
}

pub(crate) fn dock_stamp(s: &App) -> Option<(u64, u64, i64)> {
    let Route::Session { server, id } = &*s.route else {
        return None;
    };
    if !shown_for(s, server, id) {
        return None;
    }
    Some((
        s.kernel.slots.version(&AUTO_RESUME),
        crate::dialogs::usage::revision(s, server),
        s.now_minute_ms(),
    ))
}

fn session_directory(s: &App, session_id: &str) -> Option<String> {
    if let Some(info) = s.session_untracked(session_id)
        && !info.directory.is_empty()
    {
        return Some(info.directory.as_str().to_owned());
    }
    crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()))
}

fn rpc_path(method: &str) -> String {
    format!("/api/rpc/{RPC_ID}/{method}")
}

fn parse_status_output(val: Option<&Value>) -> Option<(i64, Option<String>)> {
    let output = val?.get("output")?;
    if !output.get("armed").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    let sched = output.get("schedule")?;
    let reset_at = sched.get("resetAt").and_then(Value::as_i64)?;
    let provider = sched.get("provider").and_then(Value::as_str).map(str::to_owned);
    Some((reset_at, provider))
}

fn is_rpc_unavailable(status: u16, json_body: Option<&Value>, text: &str) -> bool {
    if let Some(ty) = json_body.and_then(|v| v.get("type")).and_then(Value::as_str)
        && ty == "rpc.unavailable"
    {
        return true;
    }
    (status == 404 || status == 400 || status == 503) && text.contains("rpc.unavailable")
}

#[cfg(not(target_arch = "wasm32"))]
fn ensure_global_plugin_installed() -> Result<std::path::PathBuf, String> {
    let config_dir = std::env::var_os("OPENCODE_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_CONFIG_HOME")
                .filter(|v| !v.is_empty())
                .map(|d| std::path::PathBuf::from(d).join("opencode"))
        })
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .filter(|v| !v.is_empty())
                .map(|h| std::path::PathBuf::from(h).join(".config").join("opencode"))
        })
        .ok_or_else(|| "Could not locate OpenCode global config directory.".to_owned())?;

    let plugins_dir = config_dir.join("plugins");
    std::fs::create_dir_all(&plugins_dir)
        .map_err(|e| format!("Could not create plugins directory: {e}"))?;
    let dest = plugins_dir.join("opencode-auto-resume.js");
    std::fs::write(&dest, EMBEDDED_PLUGIN_JS)
        .map_err(|e| format!("Could not write auto-resume plugin: {e}"))?;
    Ok(dest)
}

fn sync_status(s: &mut App, server: ServerKey, session_id: String) {
    if !s.live() {
        return;
    }
    let dir = session_directory(s, &session_id);
    s.kernel.slots.get_mut(&AUTO_RESUME).apply(&session_id, Event::SyncStarted { server: server.clone() });
    let sid = session_id.clone();
    let srv_key = server.clone();
    s.job_async(move |srv| async move {
        let body = json!({ "input": { "sessionID": sid } });
        let res = srv
            .plugin_request("POST", &rpc_path("status"), Some(body), dir.as_deref(), &[], Some(RPC_TIMEOUT))
            .await;
        let armed = match res {
            Ok((status, json_body, _)) if (200..300).contains(&status) => {
                parse_status_output(json_body.as_ref())
            }
            _ => None,
        };
        Box::new(move |s: &mut App, tx: &mut Tx| {
            s.kernel
                .slots
                .get_mut(&AUTO_RESUME)
                .apply(&session_id, Event::SyncFinished { server: srv_key, armed });
            tx.instant();
        }) as Apply
    });
}

pub(super) fn arm(
    s: &mut App,
    session_id: String,
    reset_at_ms: i64,
    provider: Option<String>,
    model: Option<String>,
    tx: &mut Tx,
) {
    if !s.live() {
        return;
    }
    let server = match Tracked::untracked(&s.route) {
        Route::Session { server, id } if id == &session_id => server.clone(),
        _ => crate::servers::runtime::active(s).clone(),
    };
    let dir = session_directory(s, &session_id);
    s.kernel.slots.get_mut(&AUTO_RESUME).apply(
        &session_id,
        Event::ArmStarted { server: server.clone(), reset_at_ms },
    );
    tx.instant();

    let sid = session_id.clone();
    let srv_key = server.clone();
    let prov = provider.clone();
    let mdl = model.clone();
    s.job_async(move |srv| async move {
        let body = json!({
            "input": {
                "sessionID": sid,
                "resetAt": reset_at_ms,
                "directory": dir,
                "provider": prov,
                "model": mdl,
            }
        });
        let mut res = srv
            .plugin_request("POST", &rpc_path("arm"), Some(body.clone()), dir.as_deref(), &[], Some(RPC_TIMEOUT))
            .await;

        #[cfg(not(target_arch = "wasm32"))]
        if let Ok((status, ref json_body, ref text)) = res
            && is_rpc_unavailable(status, json_body.as_ref(), text)
            && ensure_global_plugin_installed().is_ok()
        {
            std::thread::sleep(Duration::from_millis(700));
            res = srv
                .plugin_request("POST", &rpc_path("arm"), Some(body), dir.as_deref(), &[], Some(RPC_TIMEOUT))
                .await;
        }

        let outcome: Result<(i64, Option<String>), String> = match res {
            Ok((status, json_body, text)) if (200..300).contains(&status) => {
                if let Some((at, p)) = parse_status_output(json_body.as_ref()) {
                    Ok((at, p))
                } else {
                    let msg = json_body
                        .as_ref()
                        .and_then(|v| v.get("output"))
                        .and_then(|o| o.get("error"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if text.is_empty() {
                                "Server plugin did not confirm schedule.".to_owned()
                            } else {
                                text
                            }
                        });
                    Err(msg)
                }
            }
            Ok((status, json_body, text)) => {
                if is_rpc_unavailable(status, json_body.as_ref(), &text) {
                    Err("Auto-resume server plugin is not loaded yet. Restart the OpenCode server and try again.".to_owned())
                } else {
                    let msg = json_body
                        .as_ref()
                        .and_then(|v| v.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("Auto-resume request failed (HTTP {status})."));
                    Err(msg)
                }
            }
            Err(e) => Err(format!("Could not reach OpenCode server: {e}")),
        };

        Box::new(move |s: &mut App, tx: &mut Tx| {
            let slot = s.kernel.slots.get_mut(&AUTO_RESUME);
            match outcome {
                Ok((at, p)) => slot.apply(
                    &session_id,
                    Event::ArmSucceeded { server: srv_key, reset_at_ms: at, provider: p },
                ),
                Err(message) => slot.apply(&session_id, Event::Failed { server: srv_key, message }),
            }
            tx.instant();
        }) as Apply
    });
}

pub(super) fn cancel(s: &mut App, session_id: String, tx: &mut Tx) {
    if !s.live() {
        return;
    }
    let (server, reset_at_ms) = match s.kernel.slots.untracked(&AUTO_RESUME).state(&session_id) {
        SessionState::Armed { server, reset_at_ms, .. } => (server.clone(), *reset_at_ms),
        _ => return,
    };
    let dir = session_directory(s, &session_id);
    s.kernel.slots.get_mut(&AUTO_RESUME).apply(
        &session_id,
        Event::CancelStarted { server: server.clone(), reset_at_ms },
    );
    tx.instant();

    let sid = session_id.clone();
    let srv_key = server.clone();
    s.job_async(move |srv| async move {
        let body = json!({ "input": { "sessionID": sid } });
        let res = srv
            .plugin_request("POST", &rpc_path("cancel"), Some(body), dir.as_deref(), &[], Some(RPC_TIMEOUT))
            .await;
        let err = match res {
            Ok((status, _, _)) if (200..300).contains(&status) => None,
            Ok((status, json_body, _)) => Some(
                json_body
                    .as_ref()
                    .and_then(|v| v.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("Could not cancel auto-resume (HTTP {status}).")),
            ),
            Err(e) => Some(format!("Could not reach OpenCode server: {e}")),
        };
        Box::new(move |s: &mut App, tx: &mut Tx| {
            let slot = s.kernel.slots.get_mut(&AUTO_RESUME);
            match err {
                None => slot.apply(&session_id, Event::CancelSucceeded),
                Some(message) => slot.apply(&session_id, Event::Failed { server: srv_key, message }),
            }
            tx.instant();
        }) as Apply
    });
}

pub(super) fn dismiss_error(s: &mut App, session_id: &str, tx: &mut Tx) {
    s.kernel.slots.get_mut(&AUTO_RESUME).apply(session_id, Event::DismissError);
    tx.instant();
}

pub(crate) fn on_send(s: &mut App) {
    let Route::Session { id, .. } = Tracked::untracked(&s.route) else {
        return;
    };
    let id = id.clone();
    if matches!(s.kernel.slots.untracked(&AUTO_RESUME).state(&id), SessionState::Armed { .. }) {
        s.kernel.slots.get_mut(&AUTO_RESUME).apply(&id, Event::ManualSend);
    }
}

pub(crate) fn on_step_failed(s: &mut App, session_id: &str, data: &Value) {
    if session_id.is_empty() {
        return;
    }
    let err = &data["error"];
    let ty = err["type"].as_str().unwrap_or("");
    let status = err["status"].as_u64().or_else(|| err["statusCode"].as_u64());
    let is_limit = status == Some(429)
        || ty.contains("limit")
        || ty.contains("rate")
        || ty.contains("quota");
    if !is_limit {
        return;
    }
    let server = s.checkout.active_untracked().clone();
    let created_ms = data["created"].as_i64().unwrap_or_else(crate::dialogs::usage::now_ms);
    let retry_after_ms = err["retryAfterMs"]
        .as_i64()
        .or_else(|| err["retry_after_ms"].as_i64());
    if let Some(reset_at_ms) = crate::free_limit::limit_reset_at(created_ms, retry_after_ms) {
        let provider = model_for(s, session_id).map(|m| m.provider);
        s.kernel
            .slots
            .get_mut(&AUTO_RESUME)
            .fallback_reset
            .insert(session_id.to_owned(), (server.clone(), reset_at_ms, provider));
    }
    crate::dialogs::usage::refresh(s, &server);
}

fn poll(s: &mut App, _dt: f64, _tx: &mut Tx) -> bool {
    if !s.live() {
        return false;
    }
    let (server, session_id) = match Tracked::untracked(&s.route) {
        Route::Session { server, id } => (server.clone(), id.clone()),
        _ => return false,
    };

    // 1. Sync armed status from server plugin when opening or switching sessions.
    let needs_sync = s
        .kernel
        .slots
        .untracked(&AUTO_RESUME)
        .synced
        .as_ref()
        .is_none_or(|(srv, sid)| sid != &session_id || !same_peer_key(srv, &server));
    if needs_sync {
        s.kernel.slots.get_mut(&AUTO_RESUME).synced = Some((server.clone(), session_id.clone()));
        sync_status(s, server.clone(), session_id.clone());
    }

    // 2. If armed and past resetAt + buffer, re-sync status once so the bar clears after firing.
    let now_ms = crate::dialogs::usage::now_ms().max(s.now_minute_ms());
    let past_reset = matches!(
        s.kernel.slots.untracked(&AUTO_RESUME).state(&session_id),
        SessionState::Armed { reset_at_ms, resynced_past_reset: false, .. }
            if now_ms >= reset_at_ms + POST_RESET_RESYNC_MS
    );
    if past_reset {
        if let Some(SessionState::Armed { resynced_past_reset, .. }) =
            s.kernel.slots.get_mut(&AUTO_RESUME).sessions.get_mut(&session_id)
        {
            *resynced_past_reset = true;
        }
        sync_status(s, server.clone(), session_id.clone());
    }

    // 3. Seed the existing usage meter once per server (with cooldown) so limits appear automatically.
    let snap = crate::dialogs::usage::snapshot(s, &server);
    if snap.accounts.is_empty() && !snap.loading {
        let last_seed = s
            .kernel
            .slots
            .untracked(&AUTO_RESUME)
            .usage_seeded
            .get(&server)
            .copied()
            .unwrap_or(0);
        if now_ms.saturating_sub(last_seed) >= USAGE_SEED_COOLDOWN_MS {
            s.kernel
                .slots
                .get_mut(&AUTO_RESUME)
                .usage_seeded
                .insert(server.clone(), now_ms);
            crate::dialogs::usage::refresh(s, &server);
        }
    }
    false
}

pub struct AutoResumeFeature;

impl Feature<App> for AutoResumeFeature {
    fn id(&self) -> &'static str {
        "feature.auto_resume"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&AUTO_RESUME);
        builder.schedule(crate::tick::stage::DERIVE_TIMELINE, "auto_resume.poll", poll);
    }
}
