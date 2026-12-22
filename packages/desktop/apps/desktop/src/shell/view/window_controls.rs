//! Chrome-style window control buttons (Minimize, Maximize / Restore, Close) rendered on the
//! trailing edge of custom-framed Linux titlebars when Rune does not draw OS caption buttons.

use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Color, Cx, El, Icon, Tx, icon, row};

use super::{INSTANT, chrome};
use crate::App;

/// Crisp 12 pt Minimize glyph (centered horizontal bar).
static WIN_MINIMIZE: Icon = Icon {
    name: "window-minimize",
    view: 12.0,
    body: r#"<path d="M2.25 6.5H9.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>"#,
};

/// Crisp 12 pt Maximize glyph (rounded square).
static WIN_MAXIMIZE: Icon = Icon {
    name: "window-maximize",
    view: 12.0,
    body: r#"<rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.25" fill="none" stroke="currentColor" stroke-width="1.2"/>"#,
};

/// Crisp 12 pt Restore glyph (overlapping squares).
static WIN_RESTORE: Icon = Icon {
    name: "window-restore",
    view: 12.0,
    body: r#"<rect x="2.0" y="3.5" width="6.25" height="6.25" rx="1.1" fill="none" stroke="currentColor" stroke-width="1.15"/><path d="M4.0 3.5V2.6C4.0 2.13 4.38 1.75 4.85 1.75H9.4C9.87 1.75 10.25 2.13 10.25 2.6V7.15C10.25 7.62 9.87 8.0 9.4 8.0H8.25" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/>"#,
};

/// Crisp 12 pt Close glyph (diagonal cross).
static WIN_CLOSE: Icon = Icon {
    name: "window-close",
    view: 12.0,
    body: r#"<path d="M2.75 2.75L9.25 9.25M9.25 2.75L2.75 9.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>"#,
};

/// Red hover fill for the Close button (Chrome / GNOME / Windows convention).
fn close_hover() -> Color { Color::srgba_u8(220, 51, 56, 235) }
/// Darker red press fill for the Close button.
fn close_press() -> Color { Color::srgba_u8(189, 36, 41, 255) }

/// Whether this window should render our own Chrome-style Minimize / Maximize / Close cluster:
/// true on Linux when Rune's own custom frame is active (`caption_row`), not in full screen, and
/// Rune is not drawing native overlay caption buttons (`lights_end == 0 && caption_w == 0`).
pub(crate) fn shown(cx: &Cx<App>) -> bool {
    let c = chrome();
    cfg!(target_os = "linux")
        && c.caption_row
        && c.lights_end == 0.0
        && c.caption_w == 0.0
        && !cx.is_full_screen()
}

/// Trailing cluster of Minimize, Maximize / Restore, and Close buttons.
pub(crate) fn buttons(p: &Pal, maximized: bool) -> El {
    let minimize = control_button(p, "win-minimize", "Minimize", &WIN_MINIMIZE, false)
        .on_press(|_: &mut App, tx: &mut Tx| tx.minimize());
    let (max_label, max_icon) = if maximized {
        ("Restore", &WIN_RESTORE)
    } else {
        ("Maximize", &WIN_MAXIMIZE)
    };
    let maximize = control_button(p, "win-maximize", max_label, max_icon, false)
        .on_press(|_: &mut App, tx: &mut Tx| tx.toggle_maximized());
    let close = control_button(p, "win-close", "Close", &WIN_CLOSE, true)
        .on_press(|s: &mut App, tx: &mut Tx| s.close_window(tx));

    row()
        .key("window-controls")
        .gap(2.0)
        .center_y()
        .no_window_drag()
        .child(minimize)
        .child(maximize)
        .child(close)
}

fn control_button(p: &Pal, key: &'static str, label: &'static str, glyph: &'static Icon, close: bool) -> El {
    let glyph_el = if close {
        icon(glyph, 12.0).color(p.icon_muted).group_color(Color::WHITE)
    } else {
        icon(glyph, 12.0).color(p.icon_muted).group_color(p.icon)
    };
    let btn = row()
        .key(key)
        .role("button")
        .label_static(label)
        .help(label)
        .size(34.0, 28.0)
        .radius(6.0)
        .focus_inset(p)
        .center()
        .hover_group()
        .hover(if close { close_hover() } else { p.hover })
        .press(if close { close_press() } else { p.pressed })
        .hover_motion(INSTANT, INSTANT)
        .preserve_focus_on_press(true)
        .child(glyph_el);
    if close { btn.press_color(Color::WHITE) } else { btn.press_color(p.icon) }
}
