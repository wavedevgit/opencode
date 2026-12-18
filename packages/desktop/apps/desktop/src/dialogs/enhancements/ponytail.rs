//! Global Ponytail skill detection, background installer, and first-startup recommendation modal.
//!
//! Checks all global skill directories OpenCode scans (`~/.config/opencode/skills`,
//! `$XDG_CONFIG_HOME/opencode/skills`, `~/.opencode/skills`, `~/.agents/skills`,
//! `~/.claude/skills`) for `ponytail/SKILL.md` or `ponytail.md`. When missing and not previously
//! dismissed with "Do not show again", presents a clean startup recommendation modal.

#[cfg(not(target_arch = "wasm32"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_arch = "wasm32"))]
use std::process::{Command, Stdio};
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use opencode_feature_settings::pages::enhancements::PonytailStatus;
use opencode_kernel::{AppFeedback as _, KernelBuilder, OverlayRegistration, Slot};
use opencode_ui::palette::{Elevate as _, Pal, kit};
use opencode_ui::widgets::{self, DialogSize, Fit, dialog_window, sized};
use rune::{Cx, El, Key, KeyEvent, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, Checkbox};

use crate::App;

/// Overlay stack identifier for the first-startup Ponytail recommendation modal.
pub const OVERLAY_ID: &str = "dialog.ponytail_recommended";

/// dialog-title: 15 on 20 at 530, -0.13 tracking.
const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

#[cfg(not(target_arch = "wasm32"))]
const PREFS_FILENAME: &str = "enhancements-prefs.json";

#[cfg(not(target_arch = "wasm32"))]
const PREF_KEY_DISMISSED: &str = "ponytail_dismissed";

#[cfg(not(target_arch = "wasm32"))]
const MAX_SKILL_BYTES: u64 = 512 * 1024;

#[cfg(not(target_arch = "wasm32"))]
const FALLBACK_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/DietrichGebert/ponytail/main/SKILL.md",
    "https://raw.githubusercontent.com/DietrichGebert/ponytail/main/skills/ponytail/SKILL.md",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallOrigin {
    Modal,
    Settings,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum State {
    #[default]
    Unchecked,
    Installed {
        path: String,
    },
    /// Ponytail is missing and the startup prompt is queued to open once the Enhancements plugin
    /// modal is not blocking the screen.
    PendingModal,
    ModalOpen {
        dont_show_again: bool,
        last_error: Option<String>,
    },
    Installing {
        origin: InstallOrigin,
        dont_show_again: bool,
    },
    MissingDismissed {
        last_error: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    StartupChecked {
        found: Option<String>,
        dismissed_pref: bool,
    },
    ShowPendingModal,
    RecheckRequested,
    DiskChecked {
        found: Option<String>,
    },
    ToggleDontShowAgain,
    DismissModal,
    InstallRequested,
    InstallSucceeded {
        path: String,
    },
    InstallFailed {
        error: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    CheckDisk,
    RunInstall,
    PersistDontShowAgain,
    NotifyInstalled { path: String },
    NotifyInstallFailed { error: String },
    SyncOverlay,
    Redraw,
}

/// Explicit state machine transition for Ponytail global skill detection, modal, and installation.
pub fn step(state: &mut State, event: Event) -> Vec<Effect> {
    match (event, state.clone()) {
        (Event::StartupChecked { found: Some(path), .. }, State::Unchecked) => {
            *state = State::Installed { path };
            vec![Effect::Redraw]
        }
        (Event::StartupChecked { found: None, dismissed_pref: true }, State::Unchecked) => {
            *state = State::MissingDismissed { last_error: None };
            vec![Effect::Redraw]
        }
        (Event::StartupChecked { found: None, dismissed_pref: false }, State::Unchecked) => {
            *state = State::PendingModal;
            Vec::new()
        }
        (Event::ShowPendingModal, State::PendingModal) => {
            *state = State::ModalOpen { dont_show_again: false, last_error: None };
            vec![Effect::SyncOverlay]
        }
        (Event::RecheckRequested, State::Installing { .. }) => Vec::new(),
        (Event::RecheckRequested, _) => vec![Effect::CheckDisk],
        (Event::DiskChecked { found: Some(path) }, current) => {
            let was_open = matches!(current, State::ModalOpen { .. });
            *state = State::Installed { path };
            if was_open { vec![Effect::SyncOverlay] } else { vec![Effect::Redraw] }
        }
        (Event::DiskChecked { found: None }, State::Installed { .. } | State::Unchecked) => {
            *state = State::MissingDismissed { last_error: None };
            vec![Effect::Redraw]
        }
        (Event::DiskChecked { found: None }, State::MissingDismissed { .. }) => {
            *state = State::MissingDismissed { last_error: None };
            vec![Effect::Redraw]
        }
        (Event::ToggleDontShowAgain, State::ModalOpen { dont_show_again, last_error }) => {
            *state = State::ModalOpen { dont_show_again: !dont_show_again, last_error };
            vec![Effect::Redraw]
        }
        (Event::DismissModal, State::ModalOpen { dont_show_again, .. }) => {
            *state = State::MissingDismissed { last_error: None };
            let mut effects = Vec::with_capacity(2);
            if dont_show_again {
                effects.push(Effect::PersistDontShowAgain);
            }
            effects.push(Effect::SyncOverlay);
            effects
        }
        (Event::InstallRequested, State::ModalOpen { dont_show_again, .. }) => {
            *state = State::Installing { origin: InstallOrigin::Modal, dont_show_again };
            vec![Effect::RunInstall, Effect::SyncOverlay]
        }
        (Event::InstallRequested, State::MissingDismissed { .. } | State::PendingModal | State::Unchecked) => {
            *state = State::Installing { origin: InstallOrigin::Settings, dont_show_again: false };
            vec![Effect::RunInstall, Effect::Redraw]
        }
        (Event::InstallSucceeded { path }, State::Installing { .. }) => {
            *state = State::Installed { path: path.clone() };
            vec![Effect::SyncOverlay, Effect::NotifyInstalled { path }]
        }
        (Event::InstallFailed { error }, State::Installing { origin, dont_show_again }) => {
            *state = match origin {
                InstallOrigin::Modal => State::ModalOpen { dont_show_again, last_error: Some(error.clone()) },
                InstallOrigin::Settings => State::MissingDismissed { last_error: Some(error.clone()) },
            };
            vec![Effect::SyncOverlay, Effect::NotifyInstallFailed { error }]
        }
        _ => Vec::new(),
    }
}

#[derive(Default)]
struct SlotState {
    state: State,
}

static PONYTAIL: Slot<SlotState> = Slot::new();

#[cfg(not(target_arch = "wasm32"))]
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(not(target_arch = "wasm32"))]
fn format_display_path(path: &Path, home: Option<&Path>) -> String {
    if let Some(home) = home
        && let Ok(rel) = path.strip_prefix(home)
    {
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        return format!("~/{rel_str}");
    }
    path.to_string_lossy().into_owned()
}

/// Checks every global skill directory OpenCode scans for `ponytail/SKILL.md` or `ponytail.md`.
#[cfg(not(target_arch = "wasm32"))]
pub fn installed_on_disk() -> Option<String> {
    let home = home_dir();
    let mut roots: Vec<PathBuf> = Vec::with_capacity(5);
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        roots.push(PathBuf::from(xdg).join("opencode").join("skills"));
    }
    if let Some(home) = &home {
        roots.push(home.join(".config").join("opencode").join("skills"));
        roots.push(home.join(".opencode").join("skills"));
        roots.push(home.join(".agents").join("skills"));
        roots.push(home.join(".claude").join("skills"));
    }
    for root in roots {
        for candidate in [root.join("ponytail").join("SKILL.md"), root.join("ponytail.md")] {
            if candidate.is_file() {
                return Some(format_display_path(&candidate, home.as_deref()));
            }
        }
    }
    None
}

#[cfg(target_arch = "wasm32")]
pub fn installed_on_disk() -> Option<String> {
    None
}

#[cfg(not(target_arch = "wasm32"))]
fn prefs_path() -> Option<PathBuf> {
    Some(home_dir()?.join(".opencode").join(PREFS_FILENAME))
}

#[cfg(not(target_arch = "wasm32"))]
fn is_prompt_dismissed() -> bool {
    let Some(path) = prefs_path() else { return false };
    let Ok(raw) = std::fs::read_to_string(path) else { return false };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else { return false };
    val.get(PREF_KEY_DISMISSED).and_then(serde_json::Value::as_bool) == Some(true)
}

#[cfg(target_arch = "wasm32")]
fn is_prompt_dismissed() -> bool {
    false
}

#[cfg(not(target_arch = "wasm32"))]
fn persist_prompt_dismissed(persists: bool) {
    if !persists {
        return;
    }
    let Some(path) = prefs_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut map = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| match v {
            serde_json::Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default();
    map.insert(PREF_KEY_DISMISSED.to_owned(), serde_json::Value::Bool(true));
    if let Ok(json) = serde_json::to_string_pretty(&serde_json::Value::Object(map)) {
        let _ = std::fs::write(path, json);
    }
}

#[cfg(target_arch = "wasm32")]
fn persist_prompt_dismissed(_persists: bool) {}

#[cfg(not(target_arch = "wasm32"))]
fn try_npx_install() -> bool {
    let bins: &[&str] = if cfg!(windows) { &["npx.cmd", "npx"] } else { &["npx"] };
    for bin in bins {
        let status = Command::new(bin)
            .args(["-y", "skills", "add", "DietrichGebert/ponytail", "-g", "-y"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if status.is_ok_and(|s| s.success()) {
            return true;
        }
    }
    false
}

#[cfg(not(target_arch = "wasm32"))]
fn download_skill_markdown() -> Result<String, String> {
    let agent = net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(Duration::from_secs(15)))
            .build(),
    );
    let mut last_err = String::from("Could not download Ponytail skill");
    for url in FALLBACK_URLS {
        match agent.get(*url).header("User-Agent", "opencode-desktop").call() {
            Ok(mut resp) => {
                match resp.body_mut().with_config().limit(MAX_SKILL_BYTES).read_to_string() {
                    Ok(body) if !body.trim().is_empty() => return Ok(body),
                    Ok(_) => last_err = "Downloaded skill file was empty".to_owned(),
                    Err(e) => last_err = format!("Could not read downloaded skill: {e}"),
                }
            }
            Err(e) => last_err = format!("Download failed: {e}"),
        }
    }
    Err(last_err)
}

#[cfg(not(target_arch = "wasm32"))]
fn install_global_blocking() -> Result<String, String> {
    if try_npx_install()
        && let Some(found) = installed_on_disk()
    {
        return Ok(found);
    }

    let content = download_skill_markdown()?;
    let home = home_dir().ok_or_else(|| "Could not locate your home folder.".to_owned())?;
    let targets = [
        home.join(".agents").join("skills").join("ponytail").join("SKILL.md"),
        home.join(".opencode").join("skills").join("ponytail").join("SKILL.md"),
    ];

    let mut installed_path: Option<PathBuf> = None;
    let mut last_write_err: Option<String> = None;
    for target in &targets {
        if let Some(parent) = target.parent()
            && let Err(e) = std::fs::create_dir_all(parent)
        {
            last_write_err = Some(format!("Could not create {}: {e}", parent.display()));
            continue;
        }
        match std::fs::write(target, &content) {
            Ok(()) => {
                if installed_path.is_none() {
                    installed_path = Some(target.clone());
                }
            }
            Err(e) => last_write_err = Some(format!("Could not write {}: {e}", target.display())),
        }
    }

    if let Some(found) = installed_on_disk() {
        return Ok(found);
    }
    if let Some(path) = installed_path {
        return Ok(format_display_path(&path, Some(&home)));
    }
    Err(last_write_err.unwrap_or_else(|| "Could not save Ponytail skill to your global skills folder.".to_owned()))
}

pub fn status(s: &App) -> PonytailStatus {
    match &s.kernel.slots.get(&PONYTAIL).state {
        State::Unchecked => PonytailStatus::Checking,
        State::Installing { .. } => PonytailStatus::Installing,
        State::Installed { path } => PonytailStatus::Installed(path.clone()),
        State::PendingModal => PonytailStatus::Missing { error: None },
        State::ModalOpen { last_error, .. } | State::MissingDismissed { last_error } => {
            PonytailStatus::Missing { error: last_error.clone() }
        }
    }
}

pub fn is_open(s: &App) -> bool {
    matches!(
        s.kernel.slots.get(&PONYTAIL).state,
        State::ModalOpen { .. } | State::Installing { origin: InstallOrigin::Modal, .. }
    )
}

pub fn recheck(s: &mut App, tx: &mut Tx) {
    dispatch(s, Event::RecheckRequested, tx);
}

pub fn install(s: &mut App, tx: &mut Tx) {
    dispatch(s, Event::InstallRequested, tx);
}

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let effects = step(&mut s.kernel.slots.get_mut(&PONYTAIL).state, event);
    for effect in effects {
        match effect {
            Effect::CheckDisk => {
                let found = installed_on_disk();
                dispatch(s, Event::DiskChecked { found }, tx);
            }
            Effect::RunInstall => spawn_install(s, tx),
            Effect::PersistDontShowAgain => {
                persist_prompt_dismissed(s.persists());
            }
            Effect::NotifyInstalled { path } => {
                s.toast_succeed(
                    "Ponytail skill installed".to_owned(),
                    format!("Installed globally to {path}."),
                );
            }
            Effect::NotifyInstallFailed { error } => {
                s.toast_fail("Could not install Ponytail".to_owned(), error);
            }
            Effect::SyncOverlay => {
                if is_open(s) {
                    opencode_kernel::AppOverlays::on_overlay_opened(s, OVERLAY_ID, None);
                } else {
                    let _ = s.kernel.step_overlay(opencode_kernel::OverlayEvent::Close(OVERLAY_ID));
                }
                tx.instant();
            }
            Effect::Redraw => tx.instant(),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn spawn_install(s: &mut App, tx: &mut Tx) {
    let deliver = s.deliverer();
    let spawned = std::thread::Builder::new()
        .name("ponytail-install".to_owned())
        .spawn(move || {
            let result = install_global_blocking();
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| match result {
                Ok(path) => dispatch(s, Event::InstallSucceeded { path }, tx),
                Err(error) => dispatch(s, Event::InstallFailed { error }, tx),
            }));
        });
    if let Err(e) = spawned {
        dispatch(
            s,
            Event::InstallFailed { error: format!("Could not start installer thread: {e}") },
            tx,
        );
    }
}

#[cfg(target_arch = "wasm32")]
fn spawn_install(s: &mut App, tx: &mut Tx) {
    dispatch(
        s,
        Event::InstallFailed {
            error: "Installing global skills is only available in the native desktop app.".to_owned(),
        },
        tx,
    );
}

pub(super) fn poll_startup(s: &mut App, tx: &mut Tx, enhancements_modal_blocking: bool) -> bool {
    if crate::headless() || s.fixture_run.stage.is_some() {
        return false;
    }
    match s.kernel.slots.untracked(&PONYTAIL).state {
        State::Unchecked => {
            let found = installed_on_disk();
            let dismissed_pref = is_prompt_dismissed();
            dispatch(s, Event::StartupChecked { found, dismissed_pref }, tx);
            if !enhancements_modal_blocking
                && matches!(s.kernel.slots.untracked(&PONYTAIL).state, State::PendingModal)
            {
                dispatch(s, Event::ShowPendingModal, tx);
            }
            true
        }
        State::PendingModal if !enhancements_modal_blocking => {
            dispatch(s, Event::ShowPendingModal, tx);
            true
        }
        _ => false,
    }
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
    let (dont_show_again, installing, last_error) = match &s.kernel.slots.get(&PONYTAIL).state {
        State::ModalOpen { dont_show_again, last_error } => (*dont_show_again, false, last_error.clone()),
        State::Installing { origin: InstallOrigin::Modal, dont_show_again } => (*dont_show_again, true, None),
        _ => return Vec::new(),
    };
    let title = "Install Ponytail skill";
    let detail = "Installing the Ponytail skill improves code quality and agent output. It is a must-have for getting cleaner, more focused results from OpenCode.";
    let k = &kit(p);

    let dont_show_checkbox = Checkbox::new(dont_show_again)
        .label("Do not show again")
        .disabled(installing)
        .on_toggle_tx(|s: &mut App, tx: &mut Tx| dispatch(s, Event::ToggleDontShowAgain, tx))
        .build(k)
        .key("ponytail-modal-dont-show");

    let not_now = widgets::button("Not now", ButtonVariant::Neutral)
        .disabled(installing)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::DismissModal, tx))
        .build(k)
        .key("ponytail-modal-dismiss");

    let install_btn = widgets::button(
        if installing { "Installing…" } else { "Install Ponytail" },
        ButtonVariant::Contrast,
    )
    .disabled(installing)
    .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::InstallRequested, tx))
    .build(k)
    .key("ponytail-modal-install")
    .autofocus();

    let band = |el: El| el.w_full().padding(16.0).gap(8.0);
    let mut header = band(col().key("ponytail-modal-header"))
        .child(text(title).font(TITLE).color(p.text).wrap().w_full())
        .child(text(detail).font(widgets::BODY).color(p.muted).wrap().w_full())
        .child(
            text("Installs globally so it is available in every project (~/.agents/skills/ponytail/SKILL.md).")
                .font(opencode_ui::style::UI)
                .color(p.faint)
                .wrap()
                .w_full(),
        );
    if let Some(err) = last_error {
        header = header.child(text(err).font(opencode_ui::style::UI).color(p.danger).wrap().w_full());
    }

    let footer = band(row().key("ponytail-modal-footer").center_y())
        .child(dont_show_checkbox)
        .child(spacer())
        .child(not_now)
        .child(install_btn);

    let inner = col().w_full().clip_rounded(12.0).child(header).child(footer);
    let card = col()
        .key("ponytail-modal-card")
        .role("dialog")
        .label(title)
        .radius(12.0)
        .fill(p.layer1)
        .elevate(p.overlay)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| dispatch(s, Event::DismissModal, tx))
        .child(inner);
    let card = sized(card, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()));
    widgets::modal("ponytail-recommended", p, card, None)
}

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&PONYTAIL);
    builder.register_overlay(
        OverlayRegistration::<App>::new(OVERLAY_ID)
            .with_render(crate::overlays::layer::ELEVATED_DIALOG, |s, cx| {
                let p = &crate::palette::pal(s.dark(cx));
                view(s, p, cx)
            })
            .with_key(key)
            .with_dismiss(|s, tx| dispatch(s, Event::DismissModal, tx)),
    );
}
