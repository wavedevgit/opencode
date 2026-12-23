//! Dragging a session row (sidebar New navigation, Home list, or top pinned strip) lifts a
//! floating ghost pill under the pointer and, once pulled past the tear threshold, opens that
//! session in a new standalone window without closing any open tabs, terminals, or files.

use opencode_kernel::{KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::{Elevate as _, Pal};
use rune::{Drag, El, Phase, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_theme_opencode::icons as ic;

use crate::App;

/// Pointer movement (pt) before lifting the floating drag ghost (prevents flicker on clicks).
const LIFT_DIST: f32 = 6.0;
/// Horizontal drag distance (pt) to arm popping a sidebar/Home session row into a new window.
pub(crate) const SIDEBAR_TEAR_DIST: f32 = 96.0;
/// Vertical drag distance (pt) to arm popping a horizontal titlebar pin into a new window.
pub(crate) const STRIP_TEAR_DIST: f32 = 64.0;

pub(crate) const OVERLAY_ID: &str = "overlay.row_drag";

/// Registers the row drag's state and its floating preview, and the popped-out file window's state.
pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&ROW_DRAG);
    builder.register_overlay(OverlayRegistration::<App>::new(OVERLAY_ID).with_render(
        crate::overlays::layer::FLOATING_CHROME,
        |s, cx| layer(s, &crate::palette::pal(s.dark(cx))).into_iter().collect(),
    ));
    #[cfg(not(target_arch = "wasm32"))]
    builder.register_slot(&crate::view::file_window::FILE_WINDOW);
}

pub(crate) static ROW_DRAG: Slot<RowDrag> = Slot::new();

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) enum RowDrag {
    #[default]
    Idle,
    /// Pointer is down on session row `uid` and has not moved past `LIFT_DIST` yet.
    Pressed { uid: String, title: String },
    /// Floating ghost pill is following the pointer at `at` (window points).
    Dragging { uid: String, title: String, at: [f32; 2], ready: bool },
    /// Session row `uid` was popped out into a new window; swallow its trailing `on_press`.
    Popped { uid: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TearAxis {
    /// Sidebar / Home vertical list: tear horizontally.
    Horizontal,
    /// Top horizontal pinned strip: tear vertically.
    Vertical,
}

/// Whether pointer motion `d` crossed the tear-out threshold for `axis` or left the window.
pub(crate) fn crossed_tear(d: &Drag, axis: TearAxis) -> bool {
    if !d.dx.is_finite() || !d.dy.is_finite() {
        return false;
    }
    let at = d.window_point();
    if at[0] < 0.0 || at[1] < 0.0 {
        return d.dx.hypot(d.dy) >= 16.0;
    }
    match axis {
        TearAxis::Horizontal => d.dx.abs() >= SIDEBAR_TEAR_DIST && d.dx.abs() > d.dy.abs() * 1.1,
        TearAxis::Vertical => d.dy.abs() >= STRIP_TEAR_DIST && d.dy.abs() > d.dx.abs() * 1.1,
    }
}

/// Swallows the trailing `on_press` click after a row drag popped the session out.
pub(crate) fn take_press(s: &mut App, uid: &str) -> bool {
    if matches!(s.kernel.slots.untracked(&ROW_DRAG), RowDrag::Idle) {
        return false;
    }
    let swallow = matches!(
        s.kernel.slots.untracked(&ROW_DRAG),
        RowDrag::Popped { uid: target } if target == uid
    );
    *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Idle;
    swallow
}

fn resolve_title(s: &App, server: &ServerKey, id: &str) -> String {
    if let Some(tab) = s.tabs.iter().find(|t| !t.is_draft() && t.is(server, id))
        && !tab.title.trim().is_empty()
    {
        return tab.title.clone();
    }
    if let Some(info) = s.session(id)
        && !info.title.trim().is_empty()
    {
        return info.title.to_string();
    }
    "Session".to_owned()
}

/// Handles `on_drag` for a session row: lifts a floating ghost pill while dragging, and opens
/// `(server, id)` in a new standalone window once dragged past the tear threshold (or released
/// past it).
pub(crate) fn on_drag(
    s: &mut App,
    uid: &str,
    server: &ServerKey,
    id: &str,
    axis: TearAxis,
    d: &Drag,
    tx: &mut Tx,
) {
    if tx.button() != rune::PointerButton::Primary {
        return;
    }
    match d.phase {
        Phase::Down => {
            let mods = tx.mods();
            if mods.cmd || mods.shift || !s.can_open_session_in_new_window() {
                *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Idle;
                tx.live_only();
                return;
            }
            let title = resolve_title(s, server, id);
            *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Pressed { uid: uid.to_owned(), title };
            tx.live_only();
        }
        Phase::Move => {
            let state = s.kernel.slots.untracked(&ROW_DRAG).clone();
            let (cur_uid, title) = match state {
                RowDrag::Pressed { uid: u, title } if u == uid => (u, title),
                RowDrag::Dragging { uid: u, title, .. } if u == uid => (u, title),
                _ => {
                    tx.live_only();
                    return;
                }
            };
            let dist = d.dx.hypot(d.dy);
            if dist < LIFT_DIST {
                tx.live_only();
                return;
            }
            let at = d.window_point();
            let ready = crossed_tear(d, axis);
            *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Dragging { uid: cur_uid, title, at, ready };
            tx.instant();
        }
        Phase::Up => {
            let state = std::mem::take(s.kernel.slots.get_mut(&ROW_DRAG));
            match state {
                RowDrag::Dragging { uid: cur_uid, ready: true, .. } if !d.cancelled() && cur_uid == uid => {
                    *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Popped { uid: cur_uid };
                    s.open_session_in_new_window(server, id, tx);
                    tx.instant();
                }
                RowDrag::Dragging { .. } => {
                    tx.instant();
                }
                RowDrag::Popped { uid: cur_uid } if !d.cancelled() => {
                    *s.kernel.slots.get_mut(&ROW_DRAG) = RowDrag::Popped { uid: cur_uid };
                    tx.live_only();
                }
                _ => {
                    tx.live_only();
                }
            }
        }
    }
}

/// Renders a miniaturized Chromium-style floating window preview card (unpositioned, for use with
/// `El::drag_preview` across Wayland/X11/macOS/Windows).
pub(crate) fn window_preview_body(
    key: &'static str,
    title: &str,
    badge: &str,
    dock_back: bool,
    p: &Pal,
) -> El {
    let accent = p.v2.icon_accent;
    let tab_pill = row()
        .h(22.0)
        .max_w(156.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .radius(6.0)
        .fill(p.bg_base)
        .border(1.0, p.border_muted)
        .child(
            icon(
                if dock_back { &ic::ARROW_LEFT } else { &ic::SQUARE_ARROW_TOP_RIGHT },
                11.0,
            )
            .color(accent),
        )
        .child(
            text(title.to_owned())
                .font(TextStyle::new(11.5, 530.0).lh(14.0))
                .color(p.text)
                .shrink()
                .min_w(0.0)
                .truncate(),
        );

    let dots = row()
        .gap(4.0)
        .center_y()
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted))
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted))
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted));

    let mini_bar = row()
        .w_full()
        .h(30.0)
        .px(7.0)
        .gap(6.0)
        .center_y()
        .fill(p.bg_deep)
        .child(tab_pill)
        .child(spacer())
        .child(dots);

    let skeleton = col()
        .w_full()
        .grow(1.0)
        .px(10.0)
        .py(9.0)
        .gap(6.0)
        .fill(p.bg_base)
        .child(el().w(140.0).h(6.0).radius(3.0).fill(p.hover))
        .child(el().w(188.0).h(6.0).radius(3.0).fill(p.hover.alpha(0.75)))
        .child(el().w(116.0).h(6.0).radius(3.0).fill(p.hover.alpha(0.55)))
        .child(spacer())
        .child(
            row()
                .w_full()
                .center_y()
                .child(
                    row()
                        .h(20.0)
                        .px(7.0)
                        .gap(4.0)
                        .center_y()
                        .radius(5.0)
                        .fill(accent.alpha(0.14))
                        .border(1.0, accent.alpha(0.4))
                        .child(
                            text(badge.to_owned())
                                .font(TextStyle::new(10.5, 550.0).lh(13.0))
                                .color(accent),
                        ),
                ),
        );

    col()
        .key(key)
        .w(236.0)
        .h(136.0)
        .radius(10.0)
        .fill(p.bg_deep)
        .border(1.5, accent.alpha(0.85))
        .elevate(p.raised)
        .opacity(0.96)
        .clip_soft(0.0)
        .child(mini_bar)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .px(4.0)
                .pb(4.0)
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .radius(7.0)
                        .clip_soft(0.0)
                        .child(skeleton),
                ),
        )
}

/// Renders a miniaturized Chromium-style floating window preview card anchored near `at`.
pub(crate) fn window_preview_card(
    key: &'static str,
    title: &str,
    badge: &str,
    at: [f32; 2],
    dock_back: bool,
    p: &Pal,
) -> El {
    let x = (at[0] - 44.0).max(8.0);
    let y = (at[1] + 10.0).max(8.0);
    window_preview_body(key, title, badge, dock_back, p)
        .absolute(x, y)
        .unmirrored()
        .paint_contained_self()
}

/// Floating drag ghost rendered above the shell while a session row or Wayland tab is being dragged.
pub(crate) fn layer(s: &App, p: &Pal) -> Option<El> {
    #[cfg(not(target_arch = "wasm32"))]
    if let Some((title, at, dock_back, ready)) = s.window.tear.wayland_preview() {
        let badge = if dock_back {
            if ready { "Release to dock in window" } else { "Drag out to other window" }
        } else {
            "Open in new window"
        };
        let card = window_preview_card("wayland-tab-tear-preview", title, badge, at, dock_back, p);
        return Some(
            el()
                .key("wayland-tab-tear-layer")
                .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                .inert()
                .child(card),
        );
    }

    let RowDrag::Dragging { title, at, ready, .. } = s.kernel.slots.get(&ROW_DRAG) else {
        return None;
    };
    let preview = if *ready {
        window_preview_card("session-row-drag-ghost", title, "Open in new window", *at, false, p)
    } else {
        row()
            .key("session-row-drag-ghost")
            .absolute(at[0] + 12.0, at[1] + 12.0)
            .unmirrored()
            .paint_contained_self()
            .max_w(260.0)
            .h(30.0)
            .px(10.0)
            .gap(8.0)
            .center_y()
            .radius(8.0)
            .fill(p.bg_base)
            .border(1.0, p.border_muted)
            .elevate(p.raised)
            .opacity(0.95)
            .child(icon(&ic::SQUARE_ARROW_TOP_RIGHT, 13.0).color(p.icon_muted))
            .child(
                text(title.clone())
                    .font(TextStyle::new(13.0, 500.0).lh(16.0))
                    .color(p.text)
                    .truncate(),
            )
    };
    let overlay = el()
        .key("session-row-drag-layer")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .inert()
        .child(preview);
    Some(overlay)
}
