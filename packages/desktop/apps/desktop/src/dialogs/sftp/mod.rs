//! Native `/sftp` file transfer modal (`StateSlots`).
//!
//! Browse, preview, rename, upload, and download files and folders on any connected OpenCode
//! server using the standalone `opencode-sftp` server plugin.

mod actions;
mod rpc;
mod view;
mod viewer;

use opencode_code_view::CodeDocState;
use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_ui::popup::{self, Item, Menu};
use rune::{Align, Key, KeyEvent, TextEdit, Tx};

use crate::App;
use self::rpc::{RpcError, SftpEntry};
use self::viewer::PreviewState;

pub const OVERLAY_ID: &str = "dialog.sftp";
pub(super) const SERVER_ANCHOR: &str = "sftp-dialog-server-select";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LoadState {
    Loading,
    Ready,
    PluginMissing,
    InstallingPlugin,
    Error(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum TransferState {
    Idle,
    Uploading(String),
    Downloading(String),
    CreatingFolder,
    Renaming(String),
}

#[derive(Default)]
pub(super) enum InlineForm {
    #[default]
    None,
    RenameWarning {
        path: String,
        original_name: String,
        is_dir: bool,
    },
    Rename {
        path: String,
        original_name: String,
        is_dir: bool,
        edit: TextEdit,
    },
}

pub(super) struct OpenState {
    pub server: ServerKey,
    pub path: String,
    pub path_edit: TextEdit,
    pub entries: Vec<SftpEntry>,
    pub load: LoadState,
    pub transfer: TransferState,
    pub form: InlineForm,
    pub preview: PreviewState,
    pub generation: u64,
    pub preview_generation: u64,
}

#[derive(Default)]
pub(super) enum ModalState {
    #[default]
    Closed,
    Open(Box<OpenState>),
}

#[derive(Default)]
pub(super) struct SlotState {
    pub modal: ModalState,
    pub empty_doc: CodeDocState,
}

pub(super) static SFTP: Slot<SlotState> = Slot::new();

pub(super) fn modal_state(s: &App) -> Option<&OpenState> {
    match &s.kernel.slots.get(&SFTP).modal {
        ModalState::Open(open) => Some(open),
        ModalState::Closed => None,
    }
}

pub(super) fn open_state_mut(s: &mut App) -> Option<&mut OpenState> {
    match &mut s.kernel.slots.get_mut(&SFTP).modal {
        ModalState::Open(open) => Some(open),
        ModalState::Closed => None,
    }
}

pub fn is_open(s: &App) -> bool {
    matches!(s.kernel.slots.get(&SFTP).modal, ModalState::Open(_))
}

pub(super) fn session_server(s: &App) -> ServerKey {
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

pub(super) fn resolve_server(s: &App, key: &ServerKey) -> Option<(Server, bool)> {
    if let Some(entry) = crate::servers::registry::visible(s)
        .into_iter()
        .find(|e| crate::servers::runtime::same_peer_key(&e.key(), key))
        && let Some(srv) = crate::servers::registry::server_for(&entry.conn)
    {
        return Some((srv, entry.conn.is_local_builtin()));
    }
    if crate::servers::runtime::same_peer_key(key, crate::servers::runtime::active(s))
        && let Some(srv) = s.live_server_cloned()
    {
        return Some((srv, true));
    }
    None
}

pub fn open(s: &mut App, tx: &mut Tx) {
    let server = session_server(s);
    let initial_dir = crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()))
        .unwrap_or_default();
    s.kernel.slots.get_mut(&SFTP).modal = ModalState::Open(Box::new(OpenState {
        server,
        path: initial_dir.clone(),
        path_edit: TextEdit::new(&initial_dir),
        entries: Vec::new(),
        load: LoadState::Loading,
        transfer: TransferState::Idle,
        form: InlineForm::None,
        preview: PreviewState::Closed,
        generation: 0,
        preview_generation: 0,
    }));
    opencode_kernel::AppOverlays::on_overlay_opened(s, OVERLAY_ID, None);
    load_dir(s);
    tx.instant();
}

pub fn close(s: &mut App, tx: &mut Tx) {
    if !is_open(s) {
        return;
    }
    s.kernel.slots.get_mut(&SFTP).modal = ModalState::Closed;
    let _ = s.kernel.step_overlay(opencode_kernel::OverlayEvent::Close(OVERLAY_ID));
    tx.instant();
}

pub(super) fn select_server(s: &mut App, key: ServerKey, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.server = key;
        st.path.clear();
        st.path_edit = TextEdit::new("");
        st.entries.clear();
        st.form = InlineForm::None;
        st.preview = PreviewState::Closed;
    }
    load_dir(s);
    tx.instant();
}

pub(super) fn navigate_to(s: &mut App, path: String, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.path = path.clone();
        st.path_edit = TextEdit::new(&path);
        st.form = InlineForm::None;
    }
    load_dir(s);
    tx.instant();
}

pub(super) fn navigate_up(s: &mut App, tx: &mut Tx) {
    let Some(parent) = modal_state(s).map(|st| rpc::parent_path(&st.path)) else {
        return;
    };
    navigate_to(s, parent, tx);
}

pub(super) fn submit_path_edit(s: &mut App, tx: &mut Tx) {
    let Some(next) = modal_state(s).map(|st| st.path_edit.text.trim().to_owned()) else {
        return;
    };
    navigate_to(s, next, tx);
}

pub(super) fn refresh(s: &mut App, tx: &mut Tx) {
    load_dir(s);
    tx.instant();
}

pub(super) fn close_inline_form(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.form = InlineForm::None;
    }
    tx.instant();
}

pub(super) fn open_server_menu(s: &mut App, tx: &mut Tx) {
    let Some(selected) = modal_state(s).map(|st| st.server.clone()) else {
        return;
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

pub(super) fn load_dir(s: &mut App) {
    load_dir_inner(s, None);
}

pub(super) fn load_dir_then_rename(s: &mut App, target_path: String) {
    load_dir_inner(s, Some(target_path));
}

fn load_dir_inner(s: &mut App, auto_rename_path: Option<String>) {
    let Some((server_key, path, generation)) = open_state_mut(s).map(|st| {
        st.generation = st.generation.wrapping_add(1);
        st.load = LoadState::Loading;
        (st.server.clone(), st.path.clone(), st.generation)
    }) else {
        return;
    };
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        if let Some(st) = open_state_mut(s) {
            st.load = LoadState::Error("This server is not connected.".to_owned());
        }
        return;
    };
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-list".to_owned()).spawn(move || {
            let dir_res = opencode_kit::async_task::block_on_fast(rpc::list_dir(&srv, &path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let Some(st) = open_state_mut(s) else {
                    return;
                };
                if st.generation != generation {
                    return;
                }
                match dir_res {
                    Ok((resolved_path, entries)) => {
                        st.path = resolved_path.clone();
                        st.path_edit = TextEdit::new(&resolved_path);
                        if let Some(ref target) = auto_rename_path
                            && let Some(entry) = entries.iter().find(|e| e.path == *target)
                        {
                            st.form = InlineForm::Rename {
                                path: entry.path.clone(),
                                original_name: entry.name.clone(),
                                is_dir: entry.is_dir,
                                edit: TextEdit::new(&entry.name),
                            };
                        }
                        st.entries = entries;
                        st.load = LoadState::Ready;
                    }
                    Err(RpcError::PluginMissing) => {
                        st.load = LoadState::PluginMissing;
                    }
                    Err(RpcError::Message(msg)) => {
                        st.load = LoadState::Error(msg);
                    }
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, path, generation, auto_rename_path, deliver);
    }
}

fn key_handler(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !is_open(s) {
        return false;
    }
    if ev.key == Key::Escape {
        let has_form = modal_state(s).is_some_and(|st| !matches!(st.form, InlineForm::None));
        if has_form {
            close_inline_form(s, tx);
            return true;
        }
        close(s, tx);
        return true;
    }
    false
}

pub struct SftpFeature;

impl Feature<App> for SftpFeature {
    fn id(&self) -> &'static str {
        "feature.sftp"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&SFTP);
        builder.add_command(
            CommandEntry::<App>::new(
                "sftp.open",
                "SFTP File Transfer",
                crate::commands::order::SFTP_VIEW,
                |s, tx| open(s, tx),
            )
            .describe("Browse, upload, and download files on connected servers")
            .slash("sftp"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view::render(s, p, cx)
                })
                .with_key(key_handler)
                .with_dismiss(close),
        );
    }
}
