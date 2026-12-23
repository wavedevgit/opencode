//! The next prompt an external coding agent predicts (ACP `prompt_suggestions_update`), shown as gray text in an empty
//! composer. Tab puts it in the composer without sending. The `acp-harnesses` server plugin holds the prediction;
//! agents that make none, and servers without the plugin, simply show nothing.

use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, Slot};
use rune::{Key, KeyEvent, Tracked, Tx};
use session_view::composer::ComposerHost as _;
#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};

use crate::{App, Route};

/// Provider ids the plugin registers its agents under (`EXTERNAL_HARNESS_IDS`).
const AGENTS: [&str; 5] = ["claude-code", "agy", "cursor", "kiro", "junie"];
#[cfg(not(target_arch = "wasm32"))]
const RPC_PATH: &str = "/api/rpc/acp-harnesses/suggestion";
/// The plugin holds the call open for a few seconds, because the prediction follows the reply.
#[cfg(not(target_arch = "wasm32"))]
const RPC_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_SESSIONS: usize = 64;

#[derive(Default)]
struct Entry {
    text: Option<String>,
    /// Drops the answer to a request that a newer turn made stale.
    generation: u64,
}

#[derive(Default)]
struct Suggestions {
    by_session: HashMap<String, Entry>,
}

static SUGGESTIONS: Slot<Suggestions> = Slot::new();

/// Forgets a session's suggestion as its next turn starts.
pub(crate) fn on_started(s: &mut App, session: &str) {
    if s.kernel.slots.untracked(&SUGGESTIONS).by_session.contains_key(session)
        && let Some(entry) = s.kernel.slots.get_mut(&SUGGESTIONS).by_session.get_mut(session)
    {
        entry.text = None;
        entry.generation = entry.generation.wrapping_add(1);
    }
}

/// Asks for the prediction once a session on an external agent finishes its turn.
pub(crate) fn on_ended(s: &mut App, session: &str) {
    let on_agent =
        super::auto_resume::model_for(s, session).is_some_and(|model| AGENTS.contains(&model.provider.as_str()));
    let Some(client) = s.live_server_cloned().filter(|_| on_agent) else {
        return;
    };
    let slot = s.kernel.slots.get_mut(&SUGGESTIONS);
    if slot.by_session.len() >= MAX_SESSIONS {
        slot.by_session.clear();
    }
    let entry = slot.by_session.entry(session.to_owned()).or_default();
    entry.text = None;
    entry.generation = entry.generation.wrapping_add(1);
    let generation = entry.generation;

    #[cfg(not(target_arch = "wasm32"))]
    {
        let session = session.to_owned();
        let directory = s.session_untracked(&session).map(|info| info.directory.as_str().to_owned());
        let deliver = s.deliverer();
        let _ = std::thread::Builder::new().name("agent-suggestion".to_owned()).spawn(move || {
            let answer = opencode_kit::async_task::block_on_fast(client.plugin_request(
                "POST",
                RPC_PATH,
                Some(json!({ "input": { "sessionID": session } })),
                directory.as_deref(),
                &[],
                Some(RPC_TIMEOUT),
            ));
            let Ok((200, Some(body), _)) = answer else { return };
            let Some(text) = body["output"].get("text").and_then(Value::as_str).map(str::to_owned) else {
                return;
            };
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(entry) = s.kernel.slots.get_mut(&SUGGESTIONS).by_session.get_mut(&session)
                    && entry.generation == generation
                {
                    entry.text = Some(text);
                    tx.instant();
                }
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    let _ = (client, generation);
}

/// The shown session's suggestion.
pub(crate) fn shown(s: &App) -> Option<&str> {
    let Route::Session { id, .. } = Tracked::untracked(&s.route) else {
        return None;
    };
    s.kernel.slots.get(&SUGGESTIONS).by_session.get(id.as_str())?.text.as_deref()
}

pub(crate) fn version(s: &App) -> u64 {
    s.kernel.slots.version(&SUGGESTIONS)
}

/// Tab in an empty composer takes the suggestion.
pub(crate) fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let plain = !(ev.mods.shift || ev.mods.cmd || ev.mods.ctrl || ev.mods.alt);
    if ev.key != Key::Tab || !plain || !s.composer.text.is_empty() || s.composer.is_composing() {
        return false;
    }
    let shell = s.kernel.slots.get(&crate::add_menu::ADD_MENU).shell();
    let Some(text) = shown(s).filter(|_| !shell).map(str::to_owned) else {
        return false;
    };
    s.composer.insert(&text);
    s.composer_on_change(tx);
    true
}

pub struct AgentSuggestionFeature;

impl Feature<App> for AgentSuggestionFeature {
    fn id(&self) -> &'static str {
        "feature.agent_suggestion"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&SUGGESTIONS);
    }
}
