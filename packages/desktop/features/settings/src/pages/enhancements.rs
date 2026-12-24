//! Settings › Enhancements: shows whether the OpenCode Enhancements plugin is installed on the
//! connected server and explains that it is required for OpenCode Enhanced features.

use std::collections::BTreeMap;

use opencode_kit::plugin_install::{self, Stamp};
use opencode_kit::model::{PluginInfo, PluginSource, PluginState};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost};
use opencode_ui::widgets;
use rune::{El, Tx, col, icon, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Select};
use rune_theme_opencode::icons as ic;

use super::{BODY, ExtensionsTab, LINE, NAME, Page, header, open_page, page};
use crate::host::SettingsHost;

/// Current detection status of the OpenCode Enhancements plugin.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum EnhancementsStatus {
    #[default]
    Checking,
    Installing,
    Installed(String),
    Missing,
    Unavailable,
}

/// Per-server enhancement plugins & Ponytail skill status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerEnhancementsState {
    pub key: ServerKey,
    pub name: String,
    pub is_local: bool,
    pub loading: bool,
    pub installing: bool,
    pub plugins: Option<Vec<PluginInfo>>,
    /// Installed plugin commits by file name; `None` when the server has not said.
    pub versions: Option<BTreeMap<String, Option<Stamp>>>,
    pub error: Option<String>,
    pub ponytail: PonytailStatus,
}

/// Current global detection and installation status of the Ponytail skill.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum PonytailStatus {
    #[default]
    Checking,
    Installing,
    Installed(String),
    Missing {
        error: Option<String>,
    },
}

/// Returns true when `plugin` is an active OpenCode Enhancements plugin.
pub fn is_enhancements_plugin(plugin: &PluginInfo) -> bool {
    if !matches!(plugin.state, PluginState::Active) {
        return false;
    }
    let matches_name = |value: &str| {
        let lower = value.to_ascii_lowercase();
        lower.contains("opencode-enhancements") || lower.contains("enhancements")
    };
    if plugin.id.as_deref().is_some_and(matches_name) {
        return true;
    }
    match &plugin.source {
        PluginSource::Package { target, .. } => matches_name(target),
        PluginSource::Local { path } => matches_name(path),
        _ => false,
    }
}

fn open_extensions_plugins(s: &mut dyn SettingsHost, tx: &mut Tx) {
    s.settings_pages_mut().tab = ExtensionsTab::Plugins;
    open_page(s, Page::Extensions, tx);
}

fn ponytail_status_copy(status: &PonytailStatus) -> (&'static str, String) {
    match status {
        PonytailStatus::Checking => (
            "Checking…",
            "Looking for the Ponytail skill in your global OpenCode, Agents, and Claude skill folders.".to_owned(),
        ),
        PonytailStatus::Installing => (
            "Installing…",
            "Installing the Ponytail skill globally so it is available across all of your projects…".to_owned(),
        ),
        PonytailStatus::Installed(_) => (
            "Installed",
            "Ponytail is installed globally and ready to help keep code changes focused, clean, and high quality.".to_owned(),
        ),
        PonytailStatus::Missing { .. } => (
            "Recommended",
            "Ponytail improves code quality and agent output, making it a must-have skill for getting cleaner, more focused results.".to_owned(),
        ),
    }
}

fn ponytail_card_for<H: SettingsHost + PopupHost + 'static>(
    srv: &ServerEnhancementsState,
    p: &Pal,
) -> El {
    let status = &srv.ponytail;
    let (badge, detail) = ponytail_status_copy(status);
    let checking = matches!(status, PonytailStatus::Checking);
    let installing = matches!(status, PonytailStatus::Installing);
    let installed_path = match status {
        PonytailStatus::Installed(path) => Some(path.clone()),
        _ => None,
    };
    let installed = installed_path.is_some();
    let error = match status {
        PonytailStatus::Missing { error } => error.clone(),
        _ => None,
    };
    let k = &kit(p);
    let key_install = srv.key.clone();
    let key_recheck = srv.key.clone();
    let slug = srv.key.as_str();

    let install_btn = (!installed).then(|| {
        widgets::button(
            if installing { "Installing…" } else { "Install Ponytail" },
            ButtonVariant::Contrast,
        )
        .control_size(ControlSize::Regular)
        .disabled(installing || checking)
        .on_press(move |s: &mut H, tx: &mut Tx| s.install_ponytail_server(&key_install, tx))
        .build(k)
        .key(format!("settings-ponytail-install-{slug}"))
    });

    let recheck = widgets::button(if checking { "Checking…" } else { "Check again" }, ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .disabled(checking || installing)
        .on_press(move |s: &mut H, tx: &mut Tx| s.recheck_ponytail_server(&key_recheck, tx))
        .build(k)
        .key(format!("settings-ponytail-recheck-{slug}"));

    let mut actions = row().w_full().gap(8.0);
    if let Some(btn) = install_btn {
        actions = actions.child(btn);
    }
    actions = actions.child(recheck);

    let badge_color = if installed { p.success } else { p.muted };
    let path_hint = match installed_path {
        Some(path) => format!("Found at: {path}"),
        None if srv.is_local => {
            "Global install path: ~/.agents/skills/ponytail/SKILL.md and ~/.opencode/skills/ponytail/SKILL.md"
                .to_owned()
        }
        None => format!("Installs globally on {} via the server shell.", srv.name),
    };

    let mut card = col()
        .key(format!("settings-ponytail-status-card-{slug}"))
        .w_full()
        .radius(8.0)
        .fill(p.layer1)
        .box_shadow(Pal::ring_in(p.border_muted))
        .padding(16.0)
        .gap(12.0)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(text("Ponytail skill").font(NAME).color(p.text))
                .child(
                    row()
                        .px(8.0)
                        .py(2.0)
                        .radius(999.0)
                        .fill(p.layer2)
                        .child(text(badge).font(LINE).color(badge_color)),
                ),
        )
        .child(text(detail).font(BODY).color(p.muted).wrap().w_full())
        .child(text(path_hint).font(LINE).color(p.faint).wrap().w_full());

    if let Some(err) = error {
        card = card.child(text(err).font(LINE).color(p.danger).wrap().w_full());
    }

    card.child(actions)
}

struct EnhancedPluginEntry {
    name: &'static str,
    description: &'static str,
    ids: &'static [&'static str],
    files: &'static [&'static str],
}

const ENHANCED_PLUGINS: &[EnhancedPluginEntry] = &[
    EnhancedPluginEntry {
        name: "OpenCode Enhancements",
        description: "Core companion plugin for OpenCode Enhanced.",
        ids: &["opencode-enhancements", "enhancements"],
        files: &["opencode-enhancements.js", "opencode-enhancements.ts", "opencode-enhancements"],
    },
    EnhancedPluginEntry {
        name: "Usage & Token Analytics",
        description: "Reads multi-provider quota windows, top-up balances, and session token costs on the server.",
        ids: &["usage", "opencode-usage"],
        files: &["opencode-usage.js", "opencode-usage.ts", "opencode-usage"],
    },
    EnhancedPluginEntry {
        name: "Tailscale Remote Access",
        description: "Expose your OpenCode server on your Tailnet with MagicDNS and pairing QR code.",
        ids: &["tailscale", "opencode-tailscale"],
        files: &["opencode-tailscale.js", "opencode-tailscale.ts", "opencode-tailscale"],
    },
    EnhancedPluginEntry {
        name: "Auto Resume",
        description: "Automatically resumes sessions on the server when model usage limits reset.",
        ids: &["auto-resume", "opencode-auto-resume"],
        files: &["opencode-auto-resume.js", "opencode-auto-resume.ts", "opencode-auto-resume"],
    },
    EnhancedPluginEntry {
        name: "SFTP File Transfer",
        description: "Browse, upload, and download files over SFTP or connected OpenCode servers.",
        ids: &["sftp", "opencode-sftp"],
        files: &["opencode-sftp.js", "opencode-sftp.ts", "opencode-sftp"],
    },
    EnhancedPluginEntry {
        name: "External Coding Agents",
        description: "Connect Claude Code, Antigravity, Cursor CLI, AWS Kiro CLI, and JetBrains Junie subscriptions.",
        ids: &["acp-harnesses", "opencode-acp-harnesses"],
        files: &["opencode-acp-harnesses.js", "opencode-acp-harnesses.ts", "opencode-acp-harnesses"],
    },
];

struct InstalledPluginRow {
    name: &'static str,
    file: &'static str,
    detail: &'static str,
    badge: String,
    active: bool,
    failed: bool,
    error: Option<String>,
}

#[cfg(not(target_arch = "wasm32"))]
fn plugin_on_disk(files: &[&str]) -> bool {
    let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
    else {
        return false;
    };
    let mut dirs = Vec::new();
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        dirs.push(std::path::PathBuf::from(xdg).join("opencode").join("plugins"));
    } else {
        dirs.push(home.join(".config").join("opencode").join("plugins"));
    }
    dirs.push(home.join(".opencode").join("plugins"));

    dirs.iter().any(|dir| files.iter().any(|name| dir.join(name).exists()))
}

#[cfg(target_arch = "wasm32")]
fn plugin_on_disk(_files: &[&str]) -> bool {
    false
}

fn matches_enhanced_plugin(pl: &PluginInfo, entry: &EnhancedPluginEntry) -> bool {
    let matches_str = |value: &str| {
        let lower = value.to_ascii_lowercase();
        entry.ids.iter().any(|id| lower == *id || lower.contains(id))
            || entry.files.iter().any(|f| lower.ends_with(f))
    };
    if pl.id.as_deref().is_some_and(matches_str) {
        return true;
    }
    match &pl.source {
        PluginSource::Package { target, .. } => matches_str(target),
        PluginSource::Local { path } => matches_str(path),
        _ => false,
    }
}

fn collect_enhanced_plugins_for(
    server_plugins: Option<&[PluginInfo]>,
    check_local_disk: bool,
) -> Vec<InstalledPluginRow> {
    ENHANCED_PLUGINS
        .iter()
        .map(|entry| {
            if let Some(pl) = server_plugins.and_then(|list| list.iter().find(|p| matches_enhanced_plugin(p, entry))) {
                let (badge, active, failed, error) = match &pl.state {
                    PluginState::Active => ("Active".to_owned(), true, false, None),
                    PluginState::Failed { error, .. } => ("Error".to_owned(), false, true, Some(error.clone())),
                    PluginState::Unknown(st) if !st.is_empty() => (st.clone(), false, false, None),
                    PluginState::Unknown(_) => ("Loaded".to_owned(), true, false, None),
                };
                return InstalledPluginRow {
                    name: entry.name,
                    file: entry.files[1],
                    detail: entry.description,
                    badge,
                    active,
                    failed,
                    error,
                };
            }
            if check_local_disk && plugin_on_disk(entry.files) {
                InstalledPluginRow {
                    name: entry.name,
                    file: entry.files[1],
                    detail: entry.description,
                    badge: "Installed".to_owned(),
                    active: true,
                    failed: false,
                    error: None,
                }
            } else {
                InstalledPluginRow {
                    name: entry.name,
                    file: entry.files[1],
                    detail: entry.description,
                    badge: "Not installed".to_owned(),
                    active: false,
                    failed: false,
                    error: None,
                }
            }
        })
        .collect()
}

fn server_plugins_card<H: SettingsHost + PopupHost + 'static>(srv: &ServerEnhancementsState, p: &Pal) -> El {
    let checking = srv.loading;
    let installing = srv.installing;
    let plugins = collect_enhanced_plugins_for(srv.plugins.as_deref(), srv.is_local);
    let installed_count = plugins.iter().filter(|item| item.active).count();
    let any_failed = plugins.iter().any(|item| item.failed);
    // Stamps are asked for with the plugin list, so an installed plugin without one after loading predates them.
    let stamp = |item: &InstalledPluginRow| srv.versions.as_ref().and_then(|all| all.get(item.file)).and_then(Option::as_ref);
    let outdated = |item: &InstalledPluginRow| item.active && !checking && plugin_install::outdated(item.file, stamp(item));
    let updates = plugins.iter().any(outdated);
    let all_ok = installed_count == plugins.len() && !any_failed;
    let k = &kit(p);

    let install_label = if installing {
        "Installing…"
    } else if all_ok && updates {
        "Update plugins"
    } else if all_ok {
        "Reinstall plugins"
    } else if any_failed {
        "Repair & install plugins"
    } else {
        "Install enhancement plugins"
    };
    let install_variant = if all_ok && !updates { ButtonVariant::Neutral } else { ButtonVariant::Contrast };
    let key_install = srv.key.clone();
    let key_recheck = srv.key.clone();
    let slug = srv.key.as_str();

    let install_btn = widgets::button(install_label, install_variant)
        .control_size(ControlSize::Regular)
        .disabled(installing || checking)
        .on_press(move |s: &mut H, tx: &mut Tx| s.install_enhancements_server(&key_install, tx))
        .build(k)
        .key(format!("settings-enhancements-install-{slug}"));

    let recheck = widgets::button(if checking { "Checking…" } else { "Check again" }, ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .disabled(checking || installing)
        .on_press(move |s: &mut H, tx: &mut Tx| s.recheck_enhancements_server(&key_recheck, tx))
        .build(k)
        .key(format!("settings-enhancements-recheck-{slug}"));

    let open_ext = widgets::button("Open Extensions", ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut H, tx: &mut Tx| open_extensions_plugins(s, tx))
        .build(k)
        .key(format!("settings-enhancements-extensions-{slug}"));

    let actions = row().w_full().gap(8.0).child(install_btn).child(recheck).child(open_ext);

    let mut list = col().w_full().gap(0.0);
    for (idx, item) in plugins.iter().enumerate() {
        let update = outdated(item);
        if idx > 0 {
            list = list.child(rule(1.0, p.border_muted));
        }
        let item_badge_color = if item.failed {
            p.danger
        } else if update {
            p.v1_icon_warning
        } else if item.active {
            p.success
        } else {
            p.muted
        };
        let mut info = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text(item.name).font(NAME).color(p.text).truncate())
            .child(text(item.detail).font(LINE).color(p.faint).wrap().w_full());
        if let Some(stamp) = stamp(item) {
            info = info.child(text(format!("Commit {}", stamp.short())).font(LINE).color(p.muted).truncate());
        }
        if let Some(err) = item.error.clone() {
            info = info.child(text(err).font(LINE).color(p.danger).wrap().w_full());
        }
        list = list.child(
            row()
                .key(format!("settings-enhancements-plugin-{slug}-{idx}"))
                .w_full()
                .py(8.0)
                .center_y()
                .gap(10.0)
                .child(icon(&ic::CUBE, 15.0).color(if item.failed { p.danger } else { p.icon_muted }))
                .child(info)
                .child(
                    row()
                        .px(8.0)
                        .py(2.0)
                        .radius(999.0)
                        .fill(p.layer2)
                        .child(text(if update { "Update available".to_owned() } else { item.badge.clone() }).font(LINE).color(item_badge_color)),
                ),
        );
    }

    let subtitle = if srv.is_local {
        "OpenCode Enhanced plugins installed to ~/.config/opencode/plugins/ and ~/.opencode/plugins/."
    } else {
        "OpenCode Enhanced plugins on this remote server (installed via the server shell)."
    };

    let head = row().w_full().center_y().gap(8.0).child(text("Enhancement plugins").font(NAME).color(p.text));

    let mut card = col()
        .key(format!("settings-enhancements-status-card-{slug}"))
        .w_full()
        .radius(8.0)
        .fill(p.layer1)
        .box_shadow(Pal::ring_in(p.border_muted))
        .padding(16.0)
        .gap(12.0)
        .child(head)
        .child(text(subtitle).font(BODY).color(p.muted).wrap().w_full());

    if let Some(err) = &srv.error {
        card = card.child(text(err.clone()).font(LINE).color(p.danger).wrap().w_full());
    }

    card.child(list).child(actions)
}

const SERVER_SELECT_ANCHOR: &str = "settings-enhancements-server-select";

fn open_server_menu<H: SettingsHost + PopupHost + 'static>(s: &mut H, tx: &mut Tx) {
    let servers = s.enhancements_servers();
    if servers.is_empty() {
        return;
    }
    let selected = s
        .enhancements_selected_server()
        .filter(|k| servers.iter().any(|srv| srv.key == *k))
        .unwrap_or_else(|| servers[0].key.clone());

    let mut menu = Menu::new("OpenCode server").min_width(220.0);
    for srv in &servers {
        let kind = if srv.is_local { "Local" } else { "Remote" };
        let mut item = Item::new(srv.key.as_str(), format!("{} ({kind})", srv.name));
        if srv.key == selected {
            item = item.checked(true);
        }
        menu = menu.item(item);
    }
    popup::open(s, menu, SERVER_SELECT_ANCHOR, tx, |s: &mut H, picked, tx| {
        if let Some(id) = picked {
            s.select_enhancements_server(&ServerKey::from(id), tx);
        }
    });
}

fn fallback_server_state<H: SettingsHost>(s: &H) -> ServerEnhancementsState {
    let status = s.enhancements_status();
    ServerEnhancementsState {
        key: ServerKey::from("local"),
        name: "Local".to_owned(),
        is_local: true,
        loading: matches!(status, EnhancementsStatus::Checking),
        installing: matches!(status, EnhancementsStatus::Installing),
        plugins: s.settings_pages().extensions.plugins.as_ref().and_then(|r| r.as_ref().ok()).cloned(),
        versions: None,
        error: None,
        ponytail: s.ponytail_status(),
    }
}

pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let servers = s.enhancements_servers();
    let fallback = fallback_server_state(s);
    let active = if servers.is_empty() {
        &fallback
    } else {
        s.enhancements_selected_server()
            .and_then(|k| servers.iter().find(|srv| srv.key == k))
            .unwrap_or(&servers[0])
    };

    let plugin_sections = s.plugin_sections_for_page(p, "enhancements");
    let mut body = col().w_full().gap(16.0);

    if servers.len() > 1 {
        let k = &kit(p);
        let open = s.popup().open_at(SERVER_SELECT_ANCHOR);
        let kind = if active.is_local { "Local" } else { "Remote" };
        let label = format!("{} ({kind})", active.name);
        let picker = Select::new(SERVER_SELECT_ANCHOR, &[label.as_str()])
            .current(Some(&label))
            .label("OpenCode server".to_owned())
            .open(open)
            .trigger(k)
            .key(SERVER_SELECT_ANCHOR)
            .role("button")
            .menu_button(SERVER_SELECT_ANCHOR, open_server_menu::<H>);

        let any_busy = servers.iter().any(|srv| srv.installing || srv.loading);
        let install_all = widgets::button("Install on all", ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .disabled(any_busy)
            .on_press(|s: &mut H, tx: &mut Tx| s.install_enhancements_plugin(tx))
            .build(k)
            .key("settings-enhancements-install-all");
        let check_all = widgets::button("Check all", ButtonVariant::Ghost)
            .control_size(ControlSize::Regular)
            .disabled(any_busy)
            .on_press(|s: &mut H, tx: &mut Tx| s.recheck_enhancements_plugin(tx))
            .build(k)
            .key("settings-enhancements-check-all");

        body = body.child(
            row()
                .key("settings-enhancements-server-bar")
                .w_full()
                .center_y()
                .gap(8.0)
                .child(text("Server").font(LINE).color(p.muted))
                .child(picker)
                .child(spacer())
                .child(install_all)
                .child(check_all),
        );
    }

    let acp_state = s.acp_harnesses_state(&active.key);

    body = body
        .child(super::enhanced_build::card::<H>(&s.enhanced_build(), p))
        .child(server_plugins_card::<H>(active, p))
        .child(super::acp_harnesses::card_for::<H>(active, p, &acp_state))
        .child(ponytail_card_for::<H>(active, p))
        .children(plugin_sections);

    page(
        p,
        "settings-enhancements-page",
        header(
            p,
            "Enhancements",
            "Manage OpenCode Enhanced plugins and recommended global skills across your servers.",
        ),
        body,
    )
}
