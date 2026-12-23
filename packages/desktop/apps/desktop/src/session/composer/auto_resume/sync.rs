//! Reads a session's schedule back from the server plugin when its chat opens.

use opencode_kit::servers::ServerKey;
use rune::Tx;
use serde_json::json;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use super::{AUTO_RESUME, Event, RPC_TIMEOUT, SessionState, is_rpc_unavailable, parse_status_output, rpc_path, session_directory};
use crate::App;
use crate::jobs::Apply;

/// A project that isn't loaded answers "unavailable" while the request itself loads it, so it gets a few more tries.
#[cfg(not(target_arch = "wasm32"))]
const LOAD_RETRIES: usize = 8;
#[cfg(target_arch = "wasm32")]
const LOAD_RETRIES: usize = 0;
#[cfg(not(target_arch = "wasm32"))]
const LOAD_RETRY_DELAY: Duration = Duration::from_millis(800);

pub(super) fn sync_status(s: &mut App, server: ServerKey, session_id: String) {
    if !s.live() {
        return;
    }
    let dir = session_directory(s, &session_id);
    let known = match s.kernel.slots.untracked(&AUTO_RESUME).state(&session_id) {
        SessionState::Armed { reset_at_ms, .. } => Some(*reset_at_ms),
        _ => None,
    };
    s.kernel.slots.get_mut(&AUTO_RESUME).apply(&session_id, Event::SyncStarted { server: server.clone() });
    let sid = session_id.clone();
    s.job_async(move |srv| async move {
        let mut event = Event::SyncFailed;
        for attempt in 0..=LOAD_RETRIES {
            let body = json!({ "input": { "sessionID": sid } });
            let answer = srv
                .plugin_request("POST", &rpc_path("status"), Some(body), dir.as_deref(), &[], Some(RPC_TIMEOUT))
                .await;
            match answer {
                Ok((status, body, _)) if (200..300).contains(&status) => {
                    event = Event::SyncFinished { server, armed: parse_status_output(body.as_ref()), known };
                    break;
                }
                Ok((status, body, text)) if attempt < LOAD_RETRIES && is_rpc_unavailable(status, body.as_ref(), &text) => {
                    #[cfg(not(target_arch = "wasm32"))]
                    std::thread::sleep(LOAD_RETRY_DELAY);
                }
                _ => break,
            }
        }
        Box::new(move |s: &mut App, tx: &mut Tx| {
            s.kernel.slots.get_mut(&AUTO_RESUME).apply(&session_id, event);
            tx.instant();
        }) as Apply
    });
}
