//! Opening a dedicated standalone file-viewer window (`Kind::File`): displays ONLY the detached
//! file (zero sidebar, zero chat timeline, zero composer) without closing any open terminals,
//! files, or tabs in the source window.

use opencode_kit::servers::ServerKey;

use crate::App;

/// Payload handed from the source window to a freshly opened [`super::Kind::File`] window.
#[derive(Clone, Debug)]
pub struct FileWindowTarget {
    /// Workspace-relative or absolute file path.
    pub path: String,
    /// Display filename (basename of `path`).
    pub name: String,
    /// Session/project root directory used to resolve relative `path`s.
    pub directory: String,
    /// Server key that owns the file (for remote reads when `initial_text` is absent).
    pub server: ServerKey,
    /// Cached file text already loaded in the source window, if available (enables 0 ms render).
    pub initial_text: Option<String>,
}

/// Opens a dedicated file-only window for `target` without modifying the source window's tabs,
/// terminals, or open files.
#[cfg(target_arch = "wasm32")]
pub fn open_file_window(_s: &App, _target: FileWindowTarget) -> bool {
    false
}

/// Opens a dedicated file-only window for `target` without modifying the source window's tabs,
/// terminals, or open files.
#[cfg(not(target_arch = "wasm32"))]
pub fn open_file_window(s: &App, target: FileWindowTarget) -> bool {
    if !s.persists() || s.window.id.is_empty() || target.path.is_empty() {
        return false;
    }
    let w = super::Window {
        id: format!("file-{}", super::store::new_id()),
        kind: super::Kind::File,
        file_target: Some(target),
        life: super::life::Life::File,
        ..super::Window::default()
    };
    let frame = super::handle(&s.window.id).and_then(|h| h.placement()).map(|p| super::store::Frame {
        width: p.content_size.0,
        height: p.content_size.1,
        ..super::store::Frame::default()
    });
    super::open::open(s, w, frame, false).is_some()
}

fn parse_file_tab_path(key: &str) -> Option<String> {
    if let Some(rest) = key.strip_prefix("file:") {
        if let Some(p) = crate::files::data::file_tab_path(rest) {
            return Some(p);
        }
        if let Some(inner) = rest.strip_prefix("file:").and_then(crate::files::data::file_tab_path) {
            return Some(inner);
        }
        if rest != crate::files::data::OPEN_TAB_ID && !rest.is_empty() {
            let clean = crate::files::data::document_path(rest.trim_start_matches('/'));
            if !clean.is_empty() {
                return Some(clean);
            }
        }
    }
    None
}

/// Resolves a concrete `file:` panel tab key for `(server, session_id)` and opens it in a
/// dedicated file-only window without touching the source window's open tabs, terminals, or files.
pub fn pop_out_file_tab(s: &App, server: ServerKey, session_id: &str, key: &str) -> bool {
    let Some(rel_path) = parse_file_tab_path(key) else {
        return false;
    };
    let directory = crate::files::app_link_directory(s, session_id);
    let root_id = s.root_of(session_id);
    let files = s.kernel.slots.untracked(&crate::files::FILES);
    let initial_text = files
        .sessions
        .get(session_id)
        .or_else(|| files.sessions.get(root_id))
        .and_then(|ws| ws.docs.get(&rel_path))
        .map(|doc| doc.text().to_owned());
    let name = opencode_kit::path::basename(&rel_path).to_owned();
    open_file_window(
        s,
        FileWindowTarget {
            path: rel_path,
            name,
            directory,
            server,
            initial_text,
        },
    )
}

/// Docks a detached file window back into the main window under `screen_point` (when global
/// pointer coordinates are available) or the most recently focused main window (on Wayland),
/// opening/focusing that file's tab in its side panel and closing the detached file window.
#[cfg(not(target_arch = "wasm32"))]
pub fn dock_file_back(s: &App, rel_path: &str, screen_point: Option<(i32, i32)>, tx: &mut rune::Tx) {
    let tab_key = crate::files::data::file_tab_key(rel_path);
    let target = super::OPEN.with(|o| {
        let mut candidates: Vec<_> = o
            .borrow()
            .iter()
            .filter(|w| w.life.saved() && w.id != s.window.id)
            .map(|w| (w.handle.clone(), w.app.clone(), w.focused))
            .collect();
        candidates.sort_by_key(|w| std::cmp::Reverse(w.2));
        if let Some(pt) = screen_point {
            if let Some((handle, app, _)) = candidates.iter().find(|(handle, _, _)| {
                let Some(p) = handle.placement().filter(|p| !p.minimized) else {
                    return false;
                };
                pt.0 >= p.content_position.0
                    && pt.1 >= p.content_position.1
                    && pt.0 <= p.content_position.0 + p.content_size.0 as i32
                    && pt.1 <= p.content_position.1 + p.content_size.1 as i32
            }) {
                return Some((handle.clone(), app.clone()));
            }
        }
        candidates.into_iter().next().map(|(h, a, _)| (h, a))
    });
    if let Some((handle, app)) = target {
        app.update(move |a, tx| {
            a.open_side_tab(&tab_key, None, false, true, tx);
        });
        handle.focus();
    }
    tx.close_window();
}

#[cfg(target_arch = "wasm32")]
pub fn dock_file_back(_s: &App, _rel_path: &str, _screen_point: Option<(i32, i32)>, _tx: &mut rune::Tx) {}
