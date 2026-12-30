//! Which harness runs a session (OpenCode itself, or an external coding agent): its logo on the
//! session's tabs, and its logo, name and colour on the session's card in the sidebar.

use opencode_kit::servers::ServerKey;
use rune::{Color, El, TextStyle, el, icon, row, text};

use crate::App;
use crate::palette::Pal;

/// The agent's provider id.
pub type Agent = &'static str;

const AGENTS: [Agent; 5] = ["claude-code", "agy", "cursor", "kiro", "junie"];
const OPENCODE: Agent = "opencode";

/// The external agent of session `id`, if one runs it.
pub fn agent_of(s: &App, server: &ServerKey, id: &str) -> Option<Agent> {
    harness_of(s, server, id).filter(|harness| *harness != OPENCODE)
}

/// The harness of session `id`, unless its model isn't known yet. Read as the other row facts are,
/// without subscribing to the live sessions.
pub fn harness_of(s: &App, server: &ServerKey, id: &str) -> Option<Agent> {
    let of = |info: &opencode_kit::model::SessionInfo| {
        let model = info.model.as_deref()?;
        Some(AGENTS.into_iter().find(|agent| *agent == model.provider).unwrap_or(OPENCODE))
    };
    if *server == *s.checkout.active_untracked() {
        return s.session_untracked(id).and_then(of);
    }
    s.checkout
        .with_parked_nav(server, |link, _, _, _, _| {
            link.with_nav_data(|_, sessions, _, _, _, _, _, _| sessions.iter().find(|i| i.id.as_str() == id).and_then(of))
        })
        .flatten()
        .flatten()
}

fn harness_name(harness: Agent) -> &'static str {
    match harness {
        "claude-code" => "Claude Code",
        "agy" => "Antigravity",
        "cursor" => "Cursor",
        "kiro" => "Kiro",
        "junie" => "Junie",
        _ => "OpenCode",
    }
}

/// Each harness's own colour, readable on the sidebar in either mode. High contrast keeps to its text.
fn harness_color(p: &Pal, harness: Agent) -> Color {
    if p.forced {
        return p.text;
    }
    let (dark, light) = match harness {
        "claude-code" => ("#e08a6b", "#b04e2b"),
        "agy" => ("#8ab4f8", "#1a66cc"),
        "cursor" => ("#5cc8be", "#0e746c"),
        "kiro" => ("#b19afb", "#6d3fd6"),
        "junie" => ("#7ad484", "#1e7632"),
        _ => ("#e2c07a", "#805a00"),
    };
    rune::color::hex(if p.dark { dark } else { light }).unwrap_or(p.muted)
}

/// The harness's logo and name in its colour, on a session card's second line.
pub fn harness_label(p: &Pal, harness: Agent, font: TextStyle) -> El {
    let color = harness_color(p, harness);
    row()
        .key("harness")
        .gap(5.0)
        .center_y()
        .children(agent_mark(harness, 12.0, color))
        .child(text(harness_name(harness)).font(font).color(color))
}

/// The logo alone. A row's label names the session, not its harness.
fn agent_mark(agent: Agent, size: f32, color: Color) -> Option<El> {
    Some(el().key("agent").size(size, size).center().a11y_hidden().child(icon(opencode_ui::provider_mark::named(agent)?, size).color(color)))
}

/// A 16 pt project tile `face` with the agent's logo on its lower end corner, cut clear of it. It takes
/// no room of its own, so titles keep theirs.
pub fn with_agent(p: &Pal, face: El, agent: Option<Agent>) -> El {
    const DISC: f32 = 11.0;
    let Some(mark) = agent.and_then(|agent| agent_mark(agent, 9.0, p.text)) else { return face };
    let disc = el().key("agent-disc").pin(None, None, Some(-5.0), Some(-5.0)).size(DISC, DISC).radius(DISC * 0.5).center().fill(p.bg_deep).child(mark);
    el().key("agent-face").size(16.0, 16.0).child(face).child(disc)
}
