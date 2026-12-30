//! Settings › Enhancements › External coding agents (ACP Harnesses) card.
//!
//! Displays the 5 supported external coding agent CLIs per connected OpenCode server with
//! detected installation status, subscription label, enable/disable toggle, browser access mode, and
//! whether permission prompts are allowed without asking.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets;
use rune::{El, Tx, col, icon, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Switch};
use rune_theme_opencode::icons as ic;

use super::enhancements::ServerEnhancementsState;
use super::{BODY, LINE, NAME};
use crate::host::SettingsHost;

/// Browser tool exposure mode for external coding agents.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum AcpBrowserMode {
    #[default]
    Core,
    All,
}

impl AcpBrowserMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Core => "core",
            Self::All => "all",
        }
    }

    pub fn from_str(raw: &str) -> Self {
        if raw.eq_ignore_ascii_case("all") {
            Self::All
        } else {
            Self::Core
        }
    }
}

/// One external coding agent row shown in Settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpHarnessEntry {
    pub id: String,
    pub name: String,
    pub subscription: String,
    pub installed: bool,
    pub enabled: bool,
    /// The command that logs its CLI in, if that said it has no login.
    pub login: Option<String>,
}

/// Per-server external coding agents status and configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpHarnessesState {
    pub loading: bool,
    pub saving: bool,
    pub browser_mode: AcpBrowserMode,
    /// Whether every permission prompt of an agent is answered with "allow".
    pub auto_approve: bool,
    pub harnesses: Vec<AcpHarnessEntry>,
    pub error: Option<String>,
}

impl Default for AcpHarnessesState {
    fn default() -> Self {
        Self {
            loading: false,
            saving: false,
            browser_mode: AcpBrowserMode::Core,
            auto_approve: false,
            harnesses: default_harnesses(),
            error: None,
        }
    }
}

/// Default list of all 5 supported external coding agents.
pub fn default_harnesses() -> Vec<AcpHarnessEntry> {
    vec![
        AcpHarnessEntry {
            id: "claude-code".to_owned(),
            name: "Claude Code".to_owned(),
            subscription: "Claude Pro / Max".to_owned(),
            installed: false,
            enabled: true,
            login: None,
        },
        AcpHarnessEntry {
            id: "agy".to_owned(),
            name: "Antigravity (AGY)".to_owned(),
            subscription: "Google AI Pro / Antigravity".to_owned(),
            installed: false,
            enabled: true,
            login: None,
        },
        AcpHarnessEntry {
            id: "cursor".to_owned(),
            name: "Cursor CLI".to_owned(),
            subscription: "Cursor Pro / Ultra / Teams".to_owned(),
            installed: false,
            enabled: true,
            login: None,
        },
        AcpHarnessEntry {
            id: "kiro".to_owned(),
            name: "AWS Kiro CLI".to_owned(),
            subscription: "AWS Kiro Pro / Pro+ / Power".to_owned(),
            installed: false,
            enabled: true,
            login: None,
        },
        AcpHarnessEntry {
            id: "junie".to_owned(),
            name: "JetBrains Junie".to_owned(),
            subscription: "JetBrains AI Pro / Ultimate".to_owned(),
            installed: false,
            enabled: true,
            login: None,
        },
    ]
}

fn badge_pill(label: impl Into<String>, color: rune::Color, p: &Pal) -> El {
    row()
        .px(8.0)
        .py(2.0)
        .radius(999.0)
        .fill(p.layer2)
        .child(text(label.into()).font(LINE).color(color))
}

pub fn card_for<H: SettingsHost + 'static>(
    srv: &ServerEnhancementsState,
    p: &Pal,
    state: &AcpHarnessesState,
) -> El {
    let k = &kit(p);
    let slug = srv.key.as_str();
    let key_refresh = srv.key.clone();
    let busy = state.loading || state.saving;

    let refresh_btn = widgets::button(
        if state.loading { "Checking…" } else { "Check again" },
        ButtonVariant::Neutral,
    )
    .control_size(ControlSize::Regular)
    .disabled(busy)
    .on_press(move |s: &mut H, _tx: &mut Tx| s.refresh_acp_harnesses(&key_refresh))
    .build(k)
    .key(format!("settings-acp-harnesses-refresh-{slug}"));

    let head = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(text("External coding agents").font(NAME).color(p.text))
        .child(spacer())
        .child(refresh_btn);

    let subtitle = if srv.is_local {
        "Use your existing coding assistant subscriptions directly inside OpenCode on this computer."
    } else {
        "Use your existing coding assistant subscriptions installed on this remote server."
    };

    let mut list = col().w_full().gap(0.0);
    let items = if state.harnesses.is_empty() {
        default_harnesses()
    } else {
        state.harnesses.clone()
    };

    for (idx, item) in items.into_iter().enumerate() {
        if idx > 0 {
            list = list.child(rule(1.0, p.border_muted));
        }
        let (status_label, status_color) = match (&item.login, item.installed) {
            (Some(login), true) => (format!("Log in with {login}"), p.warning),
            (None, true) => ("Installed".to_owned(), p.success),
            (_, false) => ("Not found".to_owned(), p.muted),
        };

        let srv_key = srv.key.clone();
        let harness_id = item.id.clone();
        let next_enabled = !item.enabled;
        let toggle = Switch::new(item.enabled)
            .web()
            .label(format!("Enable {}", item.name))
            .hide_label()
            .on_toggle_tx(move |s: &mut H, tx: &mut Tx| {
                s.set_acp_harness_enabled(&srv_key, &harness_id, next_enabled, tx);
            })
            .build(k);

        let info = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(4.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(text(item.name).font(NAME).color(p.text).truncate())
                    .child(badge_pill(item.subscription, p.muted, p)),
            );

        list = list.child(
            row()
                .key(format!("settings-acp-harness-{slug}-{idx}"))
                .w_full()
                .py(8.0)
                .center_y()
                .gap(10.0)
                .child(icon(opencode_ui::provider_mark::named(&item.id).unwrap_or(&ic::TERMINAL), 15.0).color(if item.installed { p.icon } else { p.icon_muted }))
                .child(info)
                .child(badge_pill(status_label, status_color, p))
                .child(toggle),
        );
    }

    let key_core = srv.key.clone();
    let key_all = srv.key.clone();
    let is_core = state.browser_mode == AcpBrowserMode::Core;
    let core_btn = widgets::button(
        "Core tools",
        if is_core { ButtonVariant::Contrast } else { ButtonVariant::Neutral },
    )
    .control_size(ControlSize::Regular)
    .disabled(busy)
    .on_press(move |s: &mut H, tx: &mut Tx| s.set_acp_browser_mode(&key_core, AcpBrowserMode::Core, tx))
    .build(k)
    .key(format!("settings-acp-browser-core-{slug}"));

    let all_btn = widgets::button(
        "All browser tools",
        if !is_core { ButtonVariant::Contrast } else { ButtonVariant::Neutral },
    )
    .control_size(ControlSize::Regular)
    .disabled(busy)
    .on_press(move |s: &mut H, tx: &mut Tx| s.set_acp_browser_mode(&key_all, AcpBrowserMode::All, tx))
    .build(k)
    .key(format!("settings-acp-browser-all-{slug}"));

    let browser_row = row()
        .key(format!("settings-acp-browser-mode-{slug}"))
        .w_full()
        .pt(8.0)
        .center_y()
        .gap(10.0)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text("Browser access").font(NAME).color(p.text))
                .child(
                    text("Choose whether external agents see essential browser controls or the full browser toolset.")
                        .font(LINE)
                        .color(p.faint)
                        .wrap()
                        .w_full(),
                ),
        )
        .child(row().gap(6.0).child(core_btn).child(all_btn));

    let key_approve = srv.key.clone();
    let next_approve = !state.auto_approve;
    let approve_switch = Switch::new(state.auto_approve)
        .web()
        .label("Allow every permission prompt")
        .hide_label()
        .on_toggle_tx(move |s: &mut H, tx: &mut Tx| s.set_acp_auto_approve(&key_approve, next_approve, tx))
        .build(k);
    let approve_row = row()
        .key(format!("settings-acp-auto-approve-{slug}"))
        .w_full()
        .pt(8.0)
        .center_y()
        .gap(10.0)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text("Allow every permission prompt").font(NAME).color(p.text))
                .child(
                    text("External agents run commands and edit files without asking you first. Anything your permission rules deny stays blocked.")
                        .font(LINE)
                        .color(p.faint)
                        .wrap()
                        .w_full(),
                ),
        )
        .child(approve_switch);

    let mut card = col()
        .key(format!("settings-acp-harnesses-card-{slug}"))
        .w_full()
        .radius(8.0)
        .fill(p.layer1)
        .box_shadow(Pal::ring_in(p.border_muted))
        .padding(16.0)
        .gap(12.0)
        .child(head)
        .child(text(subtitle).font(BODY).color(p.muted).wrap().w_full());

    if let Some(err) = &state.error {
        card = card.child(text(err.clone()).font(LINE).color(p.danger).wrap().w_full());
    }

    card.child(list).child(rule(1.0, p.border_muted)).child(browser_row).child(rule(1.0, p.border_muted)).child(approve_row)
}
