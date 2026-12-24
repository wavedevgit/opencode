//! Startup check, auto-installer, and modal requiring the OpenCode Enhancements plugin, plus
//! global detection, installation, and startup recommendation for the Ponytail skill.
//!
//! Checks `~/.opencode/plugins/` and the connected server's plugins once on startup (and whenever
//! re-checked from Settings › Enhancements). If no active enhancements plugin is found, opens a
//! startup modal explaining that the plugin is required and offering one-click auto-install to
//! `~/.opencode/plugins/opencode-enhancements.js`.

pub mod acp_harnesses;
pub mod ponytail;
pub mod servers;
pub mod updates;

#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;

use opencode_feature_settings::pages::enhancements::{EnhancementsStatus, is_enhancements_plugin};
use opencode_kernel::{AppFeedback as _, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::PluginInfo;
use opencode_servers::health::Health;
use opencode_ui::palette::{Elevate as _, Pal, kit};
use opencode_ui::widgets::{self, DialogSize, Fit, dialog_window, sized};
use rune::{Cx, El, Key, KeyEvent, TextStyle, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;

use crate::App;

/// Overlay stack identifier for the startup Enhancements plugin requirement modal.
pub const OVERLAY_ID: &str = "dialog.enhancements_required";

/// dialog-title: 15 on 20 at 530, -0.13 tracking.
const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

#[cfg(not(target_arch = "wasm32"))]
const ENHANCEMENTS_PLUGIN_SOURCE: &str =
    include_str!("../../../../../../plugins/enhancements/opencode-enhancements.ts");

#[cfg(not(target_arch = "wasm32"))]
const USAGE_PLUGIN_SOURCE: &str =
    include_str!("../../../../../../plugins/usage/opencode-usage.ts");

#[cfg(not(target_arch = "wasm32"))]
const TAILSCALE_PLUGIN_SOURCE: &str =
    include_str!("../../../../../features/settings/src/pages/servers/tailscale_plugin.ts");

#[cfg(not(target_arch = "wasm32"))]
const AUTO_RESUME_PLUGIN_SOURCE: &str =
    include_str!("../../../../../../plugins/auto-resume/opencode-auto-resume.ts");

#[cfg(not(target_arch = "wasm32"))]
pub(crate) const SFTP_PLUGIN_SOURCE: &str =
    include_str!("../../../../../../plugins/sftp/opencode-sftp.ts");

#[cfg(not(target_arch = "wasm32"))]
pub(crate) const ACP_HARNESSES_PLUGIN_SOURCE: &str =
    include_str!("../../../../../../plugins/acp-harnesses/opencode-acp-harnesses.ts");

#[cfg(not(target_arch = "wasm32"))]
pub(super) const BUNDLED_PLUGINS: &[(&str, &str)] = &[
    ("opencode-enhancements.ts", ENHANCEMENTS_PLUGIN_SOURCE),
    ("opencode-usage.ts", USAGE_PLUGIN_SOURCE),
    ("opencode-tailscale.ts", TAILSCALE_PLUGIN_SOURCE),
    ("opencode-auto-resume.ts", AUTO_RESUME_PLUGIN_SOURCE),
    ("opencode-sftp.ts", SFTP_PLUGIN_SOURCE),
    ("opencode-acp-harnesses.ts", ACP_HARNESSES_PLUGIN_SOURCE),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingReason {
    NotInstalled,
    ServerUnavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallOrigin {
    Modal,
    Settings,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum State {
    #[default]
    WaitingForServer,
    Checking {
        open_modal_if_missing: bool,
    },
    Installing {
        origin: InstallOrigin,
        reason: MissingReason,
    },
    Installed {
        label: String,
    },
    MissingModal {
        reason: MissingReason,
    },
    MissingDismissed {
        reason: MissingReason,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    StartupCheck,
    ManualRecheck,
    NoServer,
    ProbeInstalled { label: String },
    ProbeMissing { reason: MissingReason },
    InstallRequested,
    InstallSucceeded { label: String },
    InstallFailed { error: String },
    DismissModal,
    OpenSettings,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    ProbeServer,
    InstallPlugin,
    OpenEnhancementsSettings,
    NotifyInstalled { label: String },
    NotifyInstallFailed { error: String },
    SyncOverlay,
}

/// Explicit state machine transition for the Enhancements plugin requirement check & auto-install.
pub fn step(state: &mut State, event: Event) -> Vec<Effect> {
    match (event, state.clone()) {
        (Event::StartupCheck, State::WaitingForServer) => {
            *state = State::Checking { open_modal_if_missing: true };
            vec![Effect::ProbeServer]
        }
        (Event::ManualRecheck, State::Checking { .. } | State::Installing { .. }) => Vec::new(),
        (Event::ManualRecheck, current) => {
            let keep_modal = matches!(current, State::MissingModal { .. });
            *state = State::Checking { open_modal_if_missing: keep_modal };
            vec![Effect::ProbeServer, Effect::SyncOverlay]
        }
        (Event::NoServer, State::WaitingForServer) => {
            *state = State::MissingModal { reason: MissingReason::ServerUnavailable };
            vec![Effect::SyncOverlay]
        }
        (Event::ProbeInstalled { label }, State::Checking { .. }) => {
            *state = State::Installed { label };
            vec![Effect::SyncOverlay]
        }
        (Event::ProbeMissing { reason }, State::Checking { open_modal_if_missing }) => {
            *state = if open_modal_if_missing {
                State::MissingModal { reason }
            } else {
                State::MissingDismissed { reason }
            };
            vec![Effect::SyncOverlay]
        }
        (Event::InstallRequested, State::MissingModal { reason }) => {
            *state = State::Installing { origin: InstallOrigin::Modal, reason };
            vec![Effect::InstallPlugin, Effect::SyncOverlay]
        }
        (Event::InstallRequested, State::MissingDismissed { reason }) => {
            *state = State::Installing { origin: InstallOrigin::Settings, reason };
            vec![Effect::InstallPlugin, Effect::SyncOverlay]
        }
        (Event::InstallRequested, State::Installed { .. }) => {
            *state = State::Installing { origin: InstallOrigin::Settings, reason: MissingReason::NotInstalled };
            vec![Effect::InstallPlugin, Effect::SyncOverlay]
        }
        (Event::InstallSucceeded { label }, State::Installing { .. }) => {
            *state = State::Installed { label: label.clone() };
            vec![Effect::SyncOverlay, Effect::NotifyInstalled { label }]
        }
        (Event::InstallFailed { error }, State::Installing { origin, reason }) => {
            *state = match origin {
                InstallOrigin::Modal => State::MissingModal { reason },
                InstallOrigin::Settings => State::MissingDismissed { reason },
            };
            vec![Effect::SyncOverlay, Effect::NotifyInstallFailed { error }]
        }
        (Event::DismissModal, State::MissingModal { reason }) => {
            *state = State::MissingDismissed { reason };
            vec![Effect::SyncOverlay]
        }
        (Event::OpenSettings, State::MissingModal { reason }) => {
            *state = State::MissingDismissed { reason };
            vec![Effect::SyncOverlay, Effect::OpenEnhancementsSettings]
        }
        _ => Vec::new(),
    }
}

#[derive(Default)]
struct SlotState {
    state: State,
}

static ENHANCEMENTS: Slot<SlotState> = Slot::new();

#[cfg(not(target_arch = "wasm32"))]
fn plugin_install_dirs() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(xdg).join("opencode").join("plugins"));
    } else {
        dirs.push(home.join(".config").join("opencode").join("plugins"));
    }
    dirs.push(home.join(".opencode").join("plugins"));
    dirs
}

#[cfg(not(target_arch = "wasm32"))]
fn installed_on_disk() -> Option<String> {
    let dirs = plugin_install_dirs();
    if dirs.is_empty() {
        return None;
    }
    let all_present = BUNDLED_PLUGINS.iter().all(|(filename, _)| dirs.iter().any(|dir| dir.join(filename).exists()));
    if all_present {
        Some(format!("{} plugins in ~/.config/opencode/plugins/", BUNDLED_PLUGINS.len()))
    } else {
        None
    }
}

#[cfg(target_arch = "wasm32")]
fn installed_on_disk() -> Option<String> {
    None
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn install_to_disk() -> Result<String, String> {
    let dirs = plugin_install_dirs();
    if dirs.is_empty() {
        return Err("Could not resolve home directory".to_owned());
    }
    for dir in &dirs {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        for (filename, source) in BUNDLED_PLUGINS {
            let path = dir.join(filename);
            opencode_kit::plugin_install::write(&path, source)?;
        }
    }
    Ok(format!("{} plugins in ~/.config/opencode/plugins/", BUNDLED_PLUGINS.len()))
}

#[cfg(target_arch = "wasm32")]
fn install_to_disk() -> Result<String, String> {
    Err("Auto-install to ~/.opencode/plugins/ is only available in the native desktop app.".to_owned())
}

pub fn status(s: &App) -> EnhancementsStatus {
    match &s.kernel.slots.get(&ENHANCEMENTS).state {
        State::WaitingForServer | State::Checking { .. } => EnhancementsStatus::Checking,
        State::Installing { .. } => EnhancementsStatus::Installing,
        State::Installed { label } => EnhancementsStatus::Installed(label.clone()),
        State::MissingModal { reason } | State::MissingDismissed { reason } => match reason {
            MissingReason::NotInstalled => EnhancementsStatus::Missing,
            MissingReason::ServerUnavailable => EnhancementsStatus::Unavailable,
        },
    }
}

pub fn is_open(s: &App) -> bool {
    matches!(
        s.kernel.slots.get(&ENHANCEMENTS).state,
        State::MissingModal { .. } | State::Installing { origin: InstallOrigin::Modal, .. }
    )
}

fn blocks_ponytail_modal(s: &App) -> bool {
    matches!(
        s.kernel.slots.untracked(&ENHANCEMENTS).state,
        State::WaitingForServer
            | State::Checking { open_modal_if_missing: true }
            | State::MissingModal { .. }
            | State::Installing { origin: InstallOrigin::Modal, .. }
    )
}

pub fn recheck(s: &mut App, tx: &mut Tx) {
    updates::check(s);
    dispatch(s, Event::ManualRecheck, tx);
    ponytail::recheck(s, tx);
    crate::settings::pages::extensions::load(s);
    servers::refresh_all(s);
    acp_harnesses::refresh_all(s);
}

pub fn install(s: &mut App, tx: &mut Tx) {
    dispatch(s, Event::InstallRequested, tx);
    servers::install_all(s);
}

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let effects = step(&mut s.kernel.slots.get_mut(&ENHANCEMENTS).state, event);
    for effect in effects {
        match effect {
            Effect::ProbeServer => spawn_probe(s, tx),
            Effect::InstallPlugin => run_install(s, tx),
            Effect::OpenEnhancementsSettings => {
                s.open_settings_at(crate::settings::pages::Page::Enhancements);
                tx.instant();
            }
            Effect::NotifyInstalled { label } => {
                crate::settings::pages::extensions::load(s);
                s.toast_succeed(
                    "Enhancement plugins installed".to_owned(),
                    format!("Installed {label}."),
                );
            }
            Effect::NotifyInstallFailed { error } => {
                s.toast_fail("Could not install plugin".to_owned(), error);
            }
            Effect::SyncOverlay => {
                if is_open(s) {
                    opencode_kernel::AppOverlays::on_overlay_opened(s, OVERLAY_ID, None);
                } else {
                    let _ = s.kernel.step_overlay(opencode_kernel::OverlayEvent::Close(OVERLAY_ID));
                }
                tx.instant();
            }
        }
    }
}

fn run_install(s: &mut App, tx: &mut Tx) {
    match install_to_disk() {
        Ok(label) => dispatch(s, Event::InstallSucceeded { label }, tx),
        Err(error) => dispatch(s, Event::InstallFailed { error }, tx),
    }
}

fn spawn_probe(s: &mut App, tx: &mut Tx) {
    if let Some(label) = installed_on_disk() {
        dispatch(s, Event::ProbeInstalled { label }, tx);
        return;
    }
    if s.live_server_ref().is_none() {
        dispatch(s, Event::ProbeMissing { reason: MissingReason::ServerUnavailable }, tx);
        return;
    }
    s.job_async(|srv| async move {
        let fetched = srv.list_plugins(None).await.ok().and_then(|ep| ep.into_option());
        Box::new(move |s: &mut App, tx: &mut Tx| apply_probe(s, fetched, tx)) as crate::jobs::Apply
    });
}

fn apply_probe(s: &mut App, plugins: Option<Vec<PluginInfo>>, tx: &mut Tx) {
    let event = match plugins {
        Some(list) => match list.iter().find(|p| is_enhancements_plugin(p)) {
            Some(found) => Event::ProbeInstalled { label: found.label() },
            None => Event::ProbeMissing { reason: MissingReason::NotInstalled },
        },
        None => Event::ProbeMissing { reason: MissingReason::ServerUnavailable },
    };
    dispatch(s, event, tx);
}

fn poll_startup(s: &mut App, tx: &mut Tx) -> bool {
    if crate::headless() || s.fixture_run.stage.is_some() {
        return false;
    }
    let mut changed = false;
    if matches!(s.kernel.slots.untracked(&ENHANCEMENTS).state, State::WaitingForServer) {
        if let Some(label) = installed_on_disk() {
            s.kernel.slots.get_mut(&ENHANCEMENTS).state = State::Installed { label };
            changed = true;
        } else if s.live_server_ref().is_none() {
            dispatch(s, Event::NoServer, tx);
            changed = true;
        } else {
            let health = crate::servers::health::get(crate::servers::runtime::active(s));
            if !matches!(health, Some(Health::Checking { .. } | Health::Starting)) {
                dispatch(s, Event::StartupCheck, tx);
                changed = true;
            }
        }
    }
    let blocking = blocks_ponytail_modal(s);
    if ponytail::poll_startup(s, tx, blocking) {
        changed = true;
    }
    if updates::poll_startup(s) {
        changed = true;
    }
    changed
}

fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !is_open(s) {
        return false;
    }
    if ev.key == Key::Escape {
        dispatch(s, Event::DismissModal, tx);
        return true;
    }
    false
}

fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let (reason, installing) = match s.kernel.slots.get(&ENHANCEMENTS).state {
        State::MissingModal { reason } => (reason, false),
        State::Installing { origin: InstallOrigin::Modal, reason } => (reason, true),
        _ => return Vec::new(),
    };
    let title = "Enhancement plugins required";
    let detail = match reason {
        MissingReason::NotInstalled => {
            "The OpenCode Enhanced plugins (Enhancements, Usage, Tailscale, Auto Resume, SFTP, External Coding Agents) are not all installed. Auto-install will place them in ~/.config/opencode/plugins/ and ~/.opencode/plugins/."
        }
        MissingReason::ServerUnavailable => {
            "Could not verify whether all OpenCode Enhanced plugins are installed. Auto-install will place them in ~/.config/opencode/plugins/ and ~/.opencode/plugins/."
        }
    };
    let k = &kit(p);
    let open_settings = widgets::button("Open Settings", ButtonVariant::Ghost)
        .disabled(installing)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::OpenSettings, tx))
        .build(k)
        .key("enhancements-modal-settings");
    let dismiss = widgets::button("Continue anyway", ButtonVariant::Neutral)
        .disabled(installing)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::DismissModal, tx))
        .build(k)
        .key("enhancements-modal-dismiss");
    let install_btn = widgets::button(
        if installing { "Installing…" } else { "Auto-install plugins" },
        ButtonVariant::Contrast,
    )
    .disabled(installing)
    .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::InstallRequested, tx))
    .build(k)
    .key("enhancements-modal-install")
    .autofocus();
    let band = |el: El| el.w_full().padding(16.0).gap(8.0);
    let header = band(col().key("enhancements-modal-header"))
        .child(text(title).font(TITLE).color(p.text).wrap().w_full())
        .child(text(detail).font(widgets::BODY).color(p.muted).wrap().w_full())
        .child(
            text("Destination: ~/.config/opencode/plugins/ (opencode-enhancements.ts, opencode-usage.ts, opencode-tailscale.ts, opencode-auto-resume.ts, opencode-sftp.ts, opencode-acp-harnesses.ts)")
                .font(opencode_ui::style::UI)
                .color(p.faint)
                .wrap()
                .w_full(),
        );
    let footer = band(row().key("enhancements-modal-footer"))
        .child(open_settings)
        .child(spacer())
        .child(dismiss)
        .child(install_btn);
    let inner = col().w_full().clip_rounded(12.0).child(header).child(footer);
    let card = col()
        .key("enhancements-modal-card")
        .role("dialog")
        .label(title)
        .radius(12.0)
        .fill(p.layer1)
        .elevate(p.overlay)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| dispatch(s, Event::DismissModal, tx))
        .child(inner);
    let card = sized(card, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()));
    widgets::modal("enhancements-required", p, card, None)
}

/// Kernel feature registration for the Enhancements plugin & Ponytail skill startup checks and modals.
pub struct EnhancementsFeature;

impl Feature<App> for EnhancementsFeature {
    fn id(&self) -> &'static str {
        "feature.enhancements"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&ENHANCEMENTS);
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::ELEVATED_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view(s, p, cx)
                })
                .with_key(key)
                .with_dismiss(|s, tx| dispatch(s, Event::DismissModal, tx)),
        );
        acp_harnesses::register(builder);
        ponytail::register(builder);
        servers::register(builder);
        builder.schedule(crate::tick::stage::REACT_STATUS, "enhancements.startup_check", |s, _, tx| {
            poll_startup(s, tx)
        });
    }
}
