//! Rounded auto-resume bar rendered inside the session composer dock above the prompt textarea.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::style::{UI, dock_w};
use opencode_ui::widgets;
use rune::{Color, El, LocalTime, Span, Tx, el, row, text};
use rune_kit::{ButtonVariant, ControlSize};
use session_view::composer::composer_fill;
use session_view::turn_errors::{date_time, short_time};

use crate::servers::runtime::same_peer_key;
use crate::{App, Route};

use super::{
    SessionState, active_limit_window, active_low_usage_warning, arm, cancel, dismiss_error,
    dismiss_warning, model_for, session_state,
};

fn format_reset_time(reset_at_ms: i64, now_ms: i64) -> String {
    let target = LocalTime::at(reset_at_ms);
    let today = LocalTime::at(now_ms);
    let same_day = (target.year, target.month, target.day) == (today.year, today.month, today.day)
        && reset_at_ms - now_ms < 86_400_000;
    let clock = if same_day { short_time(target) } else { date_time(target) };
    let diff_ms = reset_at_ms - now_ms;
    let countdown = if diff_ms <= 60_000 {
        "soon".to_owned()
    } else {
        let mins = diff_ms / 60_000;
        if mins >= 1440 {
            format!("in {}d {}h", mins / 1440, (mins % 1440) / 60)
        } else if mins >= 60 {
            format!("in {}h {}m", mins / 60, mins % 60)
        } else {
            format!("in {mins}m")
        }
    };
    format!("Resets at {clock} ({countdown})")
}

fn status_dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(999.0).fill(color)
}

/// The routed session's bar, when [`super::dock_stamp`] says it shows.
pub(crate) fn dock_bar(s: &App, p: &Pal) -> Option<El> {
    match rune::Tracked::untracked(&s.route) {
        Route::Session { id, .. } if super::dock_stamp(s).is_some() => bar(s, p, id),
        _ => None,
    }
}

/// Renders the rounded auto-resume bar above the prompt textarea when the active session's model
/// has a limit/reset window from the usage meter or auto-resume is currently armed.
fn bar(s: &App, p: &Pal, session_id: &str) -> Option<El> {
    let server = match &*s.route {
        Route::Session { server, id } if id == session_id => server,
        _ => crate::servers::runtime::active(s),
    };
    let state = session_state(s, session_id);
    let limit = active_limit_window(s, server, session_id);
    let now_ms = crate::dialogs::usage::now_ms().max(s.now_minute_ms());
    let k = &kit(p);

    let (dot_color, lead, detail, action_el) = match state {
        SessionState::Armed { server: st, reset_at_ms, .. } if same_peer_key(&st, server) => {
            let sid = session_id.to_owned();
            let stop_btn = widgets::button("Stop auto resume", ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App, tx: &mut Tx| cancel(s, sid.clone(), tx))
                .build(k)
                .key("session-auto-resume-stop");
            (
                p.success,
                "Auto resume scheduled".to_owned(),
                Some(format_reset_time(reset_at_ms, now_ms)),
                stop_btn,
            )
        }
        SessionState::Arming { server: st, reset_at_ms } if same_peer_key(&st, server) => {
            let busy_btn = widgets::button("Scheduling…", ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(true)
                .build(k)
                .key("session-auto-resume-arming");
            (
                p.v1_icon_warning,
                "Scheduling auto resume".to_owned(),
                Some(format_reset_time(reset_at_ms, now_ms)),
                busy_btn,
            )
        }
        SessionState::Cancelling { server: st, reset_at_ms } if same_peer_key(&st, server) => {
            let busy_btn = widgets::button("Stopping…", ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(true)
                .build(k)
                .key("session-auto-resume-cancelling");
            (
                p.muted,
                "Stopping auto resume".to_owned(),
                Some(format_reset_time(reset_at_ms, now_ms)),
                busy_btn,
            )
        }
        SessionState::Error { server: st, message } if same_peer_key(&st, server) => {
            let sid_dismiss = session_id.to_owned();
            let dismiss_btn = widgets::button("Dismiss", ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App, tx: &mut Tx| dismiss_error(s, &sid_dismiss, tx))
                .build(k)
                .key("session-auto-resume-dismiss");
            let actions = if let Some(lim) = limit
                && let Some(reset_at) = lim.reset_at_ms
            {
                let sid_retry = session_id.to_owned();
                let model = model_for(s, session_id);
                let prov = Some(lim.provider.clone()).filter(|v| !v.is_empty()).or_else(|| model.as_ref().map(|m| m.provider.clone()));
                let mdl = model.map(|m| m.id);
                let retry_btn = widgets::button("Auto resume", ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App, tx: &mut Tx| {
                        arm(s, sid_retry.clone(), reset_at, prov.clone(), mdl.clone(), tx);
                    })
                    .build(k)
                    .key("session-auto-resume-retry");
                row().center_y().gap(6.0).child(dismiss_btn).child(retry_btn)
            } else {
                dismiss_btn
            };
            (p.danger, message, None, actions)
        }
        _ => {
            if let Some(lim) = limit {
                let sid = session_id.to_owned();
                let model = model_for(s, session_id);
                let prov = Some(lim.provider.clone())
                    .filter(|v| !v.is_empty())
                    .or_else(|| model.as_ref().map(|m| m.provider.clone()));
                let mdl = model.map(|m| m.id);
                let action_btn = if let Some(reset_at) = lim.reset_at_ms {
                    widgets::button("Auto resume", ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut App, tx: &mut Tx| {
                            arm(s, sid.clone(), reset_at, prov.clone(), mdl.clone(), tx);
                        })
                        .build(k)
                        .key("session-auto-resume-arm")
                } else {
                    widgets::button("Checking reset…", ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(true)
                        .build(k)
                        .key("session-auto-resume-checking")
                };
                let lead = if lim.stopped_for_limit {
                    "Usage limit reached".to_owned()
                } else {
                    format!("{} limit reached", lim.window_label)
                };
                let detail = lim.reset_at_ms.map(|ts| format_reset_time(ts, now_ms));
                (p.danger, lead, detail, action_btn)
            } else {
                let warn = active_low_usage_warning(s, server, session_id)?;
                let key = warn.dismiss_key.clone();
                let dismiss_btn = widgets::button("Dismiss", ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App, tx: &mut Tx| dismiss_warning(s, key.clone(), tx))
                    .build(k)
                    .key("session-usage-warning-dismiss");
                let left_pct = warn.remaining_percent.round() as i32;
                let lead = if warn.same_provider || warn.provider.is_empty() {
                    format!("{} limit low ({left_pct}% left)", warn.window_label)
                } else {
                    format!("{} {} limit low ({left_pct}% left)", warn.provider, warn.window_label)
                };
                let detail = warn.reset_at_ms.map(|ts| format_reset_time(ts, now_ms));
                (p.v1_icon_warning, lead, detail, dismiss_btn)
            }
        }
    };

    let bold = lead.len();
    let full = match detail {
        Some(detail) => format!("{lead} · {detail}"),
        None => lead,
    };
    // One wrapping text, so a narrow chat breaks the line instead of running it under the button.
    let message = text(full.clone())
        .font(UI.features("\"tnum\""))
        .color(p.muted)
        .spans(vec![Span::new(0, bold).weight(530.0).color(p.text)])
        .wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0);

    Some(
        row()
            .key("session-auto-resume-bar")
            .role("status")
            .label(full)
            .w_full()
            .max_w(dock_w())
            .mb(8.0)
            .px(12.0)
            .py(7.0)
            .radius(12.0)
            .fill(composer_fill(p))
            .box_shadow(Pal::ring_in(p.border))
            .center_y()
            .gap(10.0)
            .child(status_dot(dot_color))
            .child(message)
            .child(action_el),
    )
}
