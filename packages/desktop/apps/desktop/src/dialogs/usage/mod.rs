//! Native `/usage` modal dialog & per-server usage cache (`StateSlots`).
//!
//! Displays connected accounts' quotas, balances, plans, prices, provider icons, and a visual bar
//! chart, with a compatible server switcher menu per connected OpenCode server.

mod fetch;
mod harnesses;
mod plugin_rpc;
#[cfg(not(target_arch = "wasm32"))]
mod probes;
mod tokens;

use std::collections::HashMap;

use opencode_feature_settings::pages::usage::{UsageSnapshot, UsageTab, render_tab_content, tab_bar};
use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _};
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::{self, DialogKind, DialogSize, Fit, dialog_card, dialog_window, sized_modal};
use rune::{Align, Cx, El, Key, KeyEvent, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Select};

use crate::App;

pub const OVERLAY_ID: &str = "dialog.usage";
const SERVER_ANCHOR: &str = "usage-dialog-server-select";
const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum ModalState {
    #[default]
    Closed,
    Open {
        server: ServerKey,
        tab: UsageTab,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum HarnessPref {
    #[default]
    Unloaded,
    Loaded(bool),
}

#[derive(Default)]
struct ServerEntry {
    snapshot: UsageSnapshot,
    revision: u64,
    generation: u64,
}

#[derive(Default)]
struct SlotState {
    modal: ModalState,
    by_server: HashMap<ServerKey, ServerEntry>,
    include_other_harnesses: HarnessPref,
}

static USAGE: Slot<SlotState> = Slot::new();

pub fn now_ms() -> i64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64)
    }
    #[cfg(target_arch = "wasm32")]
    {
        0
    }
}

pub fn snapshot(s: &App, server: &ServerKey) -> UsageSnapshot {
    s.kernel
        .slots
        .get(&USAGE)
        .by_server
        .get(server)
        .map(|e| e.snapshot.clone())
        .unwrap_or_default()
}

pub fn revision(s: &App, server: &ServerKey) -> u64 {
    s.kernel.slots.get(&USAGE).by_server.get(server).map_or(0, |e| e.revision)
}

pub fn is_open(s: &App) -> bool {
    matches!(s.kernel.slots.get(&USAGE).modal, ModalState::Open { .. })
}

pub fn include_other_harnesses(s: &App) -> bool {
    match s.kernel.slots.get(&USAGE).include_other_harnesses {
        HarnessPref::Loaded(v) => v,
        HarnessPref::Unloaded => harnesses::load_include_other_harnesses(),
    }
}

fn ensure_harness_pref_loaded(s: &mut App) -> bool {
    let slot = s.kernel.slots.get_mut(&USAGE);
    match slot.include_other_harnesses {
        HarnessPref::Loaded(v) => v,
        HarnessPref::Unloaded => {
            let v = harnesses::load_include_other_harnesses();
            slot.include_other_harnesses = HarnessPref::Loaded(v);
            v
        }
    }
}

pub fn set_include_other_harnesses(s: &mut App, enabled: bool, server: &ServerKey, tx: &mut Tx) {
    s.kernel.slots.get_mut(&USAGE).include_other_harnesses = HarnessPref::Loaded(enabled);
    harnesses::persist_include_other_harnesses(enabled);
    refresh_shown(s, server);
    tx.instant();
}

fn resolve_server(s: &App, key: &ServerKey) -> Option<(opencode_kit::client::Server, bool)> {
    if let Some(entry) = crate::servers::registry::visible(s).into_iter().find(|e| e.key() == *key)
        && let Some(srv) = crate::servers::registry::server_for(&entry.conn)
    {
        return Some((srv, entry.conn.is_local_builtin()));
    }
    if *key == *crate::servers::runtime::active(s)
        && let Some(srv) = s.live_server_cloned()
    {
        return Some((srv, true));
    }
    None
}

/// Fetches usage in the background. External agents keep their last reading: asking them starts their CLIs.
pub fn refresh(s: &mut App, server_key: &ServerKey) {
    let loading = s.kernel.slots.get(&USAGE).by_server.get(server_key).is_some_and(|e| e.snapshot.loading);
    if !loading {
        fetch(s, server_key, false);
    }
}

/// Fetches usage for someone looking at it, which also asks the external agents for their limits.
pub fn refresh_shown(s: &mut App, server_key: &ServerKey) {
    fetch(s, server_key, true);
}

fn fetch(s: &mut App, server_key: &ServerKey, refresh_agents: bool) {
    let include_harnesses = ensure_harness_pref_loaded(s);
    let generation = {
        let slot = s.kernel.slots.get_mut(&USAGE);
        let entry = slot.by_server.entry(server_key.clone()).or_default();
        entry.generation = entry.generation.wrapping_add(1);
        entry.revision = entry.revision.wrapping_add(1);
        entry.snapshot.loading = true;
        entry.snapshot.error = None;
        entry.generation
    };
    let Some((srv, is_local)) = resolve_server(s, server_key) else {
        let slot = s.kernel.slots.get_mut(&USAGE);
        if let Some(entry) = slot.by_server.get_mut(server_key)
            && entry.generation == generation
        {
            entry.snapshot.loading = false;
            entry.snapshot.error = Some("Server is not connected.".to_owned());
            entry.revision = entry.revision.wrapping_add(1);
        }
        return;
    };
    let key = server_key.clone();
    let active_dir = crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()));
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("usage-fetch".into()).spawn(move || {
            let snap = opencode_kit::async_task::block_on_fast(fetch::fetch_for_server(
                &srv,
                is_local,
                active_dir.as_deref(),
                include_harnesses,
                refresh_agents,
            ));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&USAGE);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.generation == generation
                {
                    entry.snapshot = snap;
                    entry.revision = entry.revision.wrapping_add(1);
                    tx.instant();
                }
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let fut = async move {
            let snap = fetch::fetch_for_server(&srv, is_local, active_dir.as_deref(), include_harnesses, refresh_agents).await;
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let slot = s.kernel.slots.get_mut(&USAGE);
                if let Some(entry) = slot.by_server.get_mut(&key)
                    && entry.generation == generation
                {
                    entry.snapshot = snap;
                    entry.revision = entry.revision.wrapping_add(1);
                    tx.instant();
                }
            }));
        };
        let _ = opencode_kit::async_task::spawn_async("usage-fetch", fut);
    }
}

fn session_server(s: &App) -> ServerKey {
    let candidate = match &*s.route {
        crate::Route::Session { server, .. } => server.clone(),
        _ => s
            .current_tab()
            .and_then(|uid| s.tabs.iter().find(|t| t.uid() == uid).map(|t| t.server.clone()))
            .unwrap_or_else(|| crate::servers::runtime::active(s).clone()),
    };
    crate::servers::registry::visible(s)
        .into_iter()
        .find(|e| crate::servers::runtime::same_peer_key(&e.key(), &candidate))
        .map_or(candidate, |e| e.key())
}

pub fn open(s: &mut App, tx: &mut Tx) {
    let active = session_server(s);
    s.kernel.slots.get_mut(&USAGE).modal = ModalState::Open { server: active.clone(), tab: UsageTab::Quotas };
    opencode_kernel::AppOverlays::on_overlay_opened(s, OVERLAY_ID, None);
    refresh_shown(s, &active);
    tx.instant();
}

pub fn close(s: &mut App, tx: &mut Tx) {
    if !is_open(s) {
        return;
    }
    s.kernel.slots.get_mut(&USAGE).modal = ModalState::Closed;
    let _ = s.kernel.step_overlay(opencode_kernel::OverlayEvent::Close(OVERLAY_ID));
    tx.instant();
}

fn select_server(s: &mut App, key: ServerKey, tx: &mut Tx) {
    let tab = match s.kernel.slots.get(&USAGE).modal {
        ModalState::Open { tab, .. } => tab,
        ModalState::Closed => UsageTab::Quotas,
    };
    s.kernel.slots.get_mut(&USAGE).modal = ModalState::Open { server: key.clone(), tab };
    refresh_shown(s, &key);
    tx.instant();
}

fn select_tab(s: &mut App, tab: UsageTab, tx: &mut Tx) {
    if let ModalState::Open { tab: cur, .. } = &mut s.kernel.slots.get_mut(&USAGE).modal {
        *cur = tab;
        tx.instant();
    }
}

fn toggle_other_harnesses(s: &mut App, enabled: bool, tx: &mut Tx) {
    let server = match &s.kernel.slots.get(&USAGE).modal {
        ModalState::Open { server, .. } => server.clone(),
        ModalState::Closed => return,
    };
    set_include_other_harnesses(s, enabled, &server, tx);
}

fn open_server_menu(s: &mut App, tx: &mut Tx) {
    let selected = match &s.kernel.slots.get(&USAGE).modal {
        ModalState::Open { server, .. } => server.clone(),
        ModalState::Closed => return,
    };
    let servers = crate::servers::registry::visible(s);
    let mut menu = Menu::new("Server").align(Align::End).min_width(200.0).gap(6.0);
    for srv in &servers {
        let k = srv.key();
        let label = crate::servers::runtime::label(&k);
        menu = menu.item(Item::new(k.as_str().to_owned(), label).checked(k == selected));
    }
    popup::open(s, menu, SERVER_ANCHOR, tx, |s: &mut App, picked, tx| {
        let Some(id) = picked else {
            return;
        };
        if let Some(found) = crate::servers::registry::visible(s).into_iter().find(|e| e.key().as_str() == id) {
            select_server(s, found.key(), tx);
        }
    });
}

fn key_handler(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !is_open(s) {
        return false;
    }
    if ev.key == Key::Escape {
        close(s, tx);
        return true;
    }
    false
}

fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let ModalState::Open { server, tab } = s.kernel.slots.get(&USAGE).modal.clone() else {
        return Vec::new();
    };
    let snap = snapshot(s, &server);
    let k = &kit(p);

    let servers = crate::servers::registry::visible(s);
    let server_label = crate::servers::runtime::label(&server);
    let server_switcher = (servers.len() > 1).then(|| {
        let open = s.popup.open_at(SERVER_ANCHOR);
        Select::new(SERVER_ANCHOR, &[server_label.as_str()])
            .current(Some(&server_label))
            .label("OpenCode server".to_owned())
            .open(open)
            .trigger(k)
            .key(SERVER_ANCHOR)
            .role("button")
            .menu_button(SERVER_ANCHOR, open_server_menu)
    });

    let refresh_srv = server.clone();
    let refresh_btn = widgets::button(if snap.loading { "Refreshing…" } else { "Refresh" }, ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .disabled(snap.loading)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            refresh_shown(s, &refresh_srv);
            tx.instant();
        })
        .build(k)
        .key("usage-dialog-refresh");

    let open_settings_btn = widgets::button("Open in Settings", ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut App, tx: &mut Tx| {
            close(s, tx);
            s.open_settings_at(crate::settings::pages::Page::Usage);
            tx.instant();
        })
        .build(k)
        .key("usage-dialog-settings");

    let close_btn = widgets::button("Close", ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut App, tx: &mut Tx| close(s, tx))
        .build(k)
        .key("usage-dialog-close");

    let mut header = row()
        .key("usage-dialog-header")
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .center_y()
        .child(text("Usage").font(TITLE).color(p.text))
        .child(spacer());
    if let Some(sw) = server_switcher {
        header = header.child(sw);
    }
    header = header.child(refresh_btn).child(open_settings_btn).child(close_btn);

    let include_harnesses = include_other_harnesses(s);
    let scroll_body = scroller("usage-dialog-scroll").hidden(
        col().w_full().grow(1.0).shrink().min_h(0.0),
        col()
            .w_full()
            .px(16.0)
            .pb(16.0)
            .gap(4.0)
            .child(tab_bar::<App>(p, tab, select_tab))
            .child(render_tab_content::<App>(
                p,
                &snap,
                tab,
                now_ms(),
                include_harnesses,
                toggle_other_harnesses,
            )),
    );

    let card = dialog_card(p, DialogKind::Form)
        .key("usage-dialog-card")
        .role("dialog")
        .label("Usage")
        .clip_soft(0.0)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| close(s, tx))
        .child(header)
        .child(scroll_body);

    sized_modal("usage-dialog", p, DialogSize::Large, Fit::Fixed, dialog_window(cx, s.effective_zoom()), card)
}

pub struct UsageFeature;

impl Feature<App> for UsageFeature {
    fn id(&self) -> &'static str {
        "feature.usage"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&USAGE);
        builder.add_command(
            CommandEntry::<App>::from_key(
                "usage.view",
                opencode_i18n::key!("command.usage.view"),
                crate::commands::order::USAGE_VIEW,
                |s, tx| open(s, tx),
            )
            .describe(opencode_i18n::key!("command.usage.view.description"))
            .slash("usage"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view(s, p, cx)
                })
                .with_key(key_handler)
                .with_dismiss(|s, tx| close(s, tx)),
        );
    }
}
