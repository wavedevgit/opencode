//! Asks once, on Home, whether sessions show as tabs or in the sidebar. The sidebar says what each
//! session is doing, but Tabs is the default, so few would find it. Whoever has left the default
//! isn't asked.

use std::cell::Cell;

use opencode_feature_settings::new_navigation::NavMode;
use opencode_kernel::Slot;

use super::*;

const GLOBAL: &str = "opencode.global.dat";
const KEY: &str = "home.layout-choice";

pub static LAYOUT_CHOICE: Slot<LayoutChoice> = Slot::new();

#[derive(Default)]
pub struct LayoutChoice {
    asked: Cell<Option<bool>>,
}

impl LayoutChoice {
    fn asked(&self) -> bool {
        if let Some(asked) = self.asked.get() {
            return asked;
        }
        let asked = crate::storage::json(GLOBAL, KEY).is_some_and(|v| v["asked"].as_bool() == Some(true));
        self.asked.set(Some(asked));
        asked
    }
}

fn done(s: &mut App, tx: &mut Tx) {
    s.kernel.slots.get_mut(&LAYOUT_CHOICE).asked.set(Some(true));
    if s.persists() {
        crate::storage::set_json(GLOBAL, KEY, &serde_json::json!({ "asked": true }));
    }
    tx.animated();
}

/// The question over Home's sessions, until it is answered or dismissed.
pub(super) fn layout_choice(s: &App, p: &Pal) -> Option<El> {
    // A narrow window has neither, whatever is chosen.
    if s.narrow() || s.settings.new_navigation.mode != NavMode::Tabs || s.kernel.slots.get(&LAYOUT_CHOICE).asked() {
        return None;
    }
    let close = row()
        .key("home-layout-dismiss")
        .role("button")
        .label_static(t!("common.dismiss"))
        .help(t!("common.dismiss"))
        .size(24.0, 24.0)
        .center()
        .radius(4.0)
        .focus_inset(p)
        .hover(p.hover)
        .on_press(done)
        .child(icon(&ic::CLOSE, 16.0).color(p.icon_muted));
    let words = col()
        .key("words")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(4.0)
        .child(text(t!("navigation.setting.mode.title")).font(UI_MED).color(p.text))
        .child(text(t!("navigation.setting.mode.description")).font(UI).color(p.muted).wrap());
    let cards = opencode_feature_settings::pages::sidebar_nav::choice(s, p, done);
    Some(
        row()
            .key("home-layout-choice")
            .w_full()
            .items_start()
            .gap(16.0)
            .padding(16.0)
            .radius(8.0)
            .fill(p.layer1)
            .child(words)
            .child(cards)
            .child(close),
    )
}
