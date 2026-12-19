//! Native `/sftp` file transfer modal (`StateSlots`).
//!
//! Browse, upload, and download files over SFTP (SSH hosts & `~/.ssh/config`) or directly on any
//! connected OpenCode server using the standalone `opencode-sftp` server plugin.

mod rpc;
mod view;

use opencode_kernel::{AppFeedback as _, CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_ui::popup::{self, Item, Menu};
use rune::{Align, FileDialogOptions, Key, KeyEvent, TextEdit, Tx};

use crate::App;
use self::rpc::{ConnectionMode, RpcError, SftpEntry, SftpProfile};

pub const OVERLAY_ID: &str = "dialog.sftp";
pub(super) const SERVER_ANCHOR: &str = "sftp-dialog-server-select";
pub(super) const HOST_ANCHOR: &str = "sftp-dialog-host-select";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) enum LoadState {
    #[default]
    Loading,
    Ready,
    PluginMissing,
    InstallingPlugin,
    Error(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) enum TransferState {
    #[default]
    Idle,
    Uploading(String),
    Downloading(String),
    CreatingFolder,
}

#[derive(Default)]
pub(super) struct SshForm {
    pub name: TextEdit,
    pub host: TextEdit,
    pub port: TextEdit,
    pub user: TextEdit,
    pub identity_file: TextEdit,
}

#[derive(Default)]
pub(super) enum InlineForm {
    #[default]
    None,
    AddSshHost(SshForm),
    NewFolder(TextEdit),
}

pub(super) struct OpenState {
    pub server: ServerKey,
    pub mode: ConnectionMode,
    pub path: String,
    pub path_edit: TextEdit,
    pub entries: Vec<SftpEntry>,
    pub profiles: Vec<SftpProfile>,
    pub load: LoadState,
    pub transfer: TransferState,
    pub form: InlineForm,
    pub generation: u64,
}

#[derive(Default)]
pub(super) enum ModalState {
    #[default]
    Closed,
    Open(Box<OpenState>),
}

#[derive(Default)]
struct SlotState {
    modal: ModalState,
}

static SFTP: Slot<SlotState> = Slot::new();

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

fn resolve_server(s: &App, key: &ServerKey) -> Option<(Server, bool)> {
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

pub fn open(s: &mut App, tx: &mut Tx) {
    let server = session_server(s);
    let initial_dir = crate::settings::SettingsHost::active_session_directory(s)
        .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()))
        .unwrap_or_default();
    s.kernel.slots.get_mut(&SFTP).modal = ModalState::Open(Box::new(OpenState {
        server,
        mode: ConnectionMode::Server,
        path: initial_dir.clone(),
        path_edit: TextEdit::new(&initial_dir),
        entries: Vec::new(),
        profiles: Vec::new(),
        load: LoadState::Loading,
        transfer: TransferState::Idle,
        form: InlineForm::None,
        generation: 0,
    }));
    opencode_kernel::AppOverlays::on_overlay_opened(s, OVERLAY_ID, None);
    load_profiles_and_dir(s, true);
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
        st.mode = ConnectionMode::Server;
        st.path.clear();
        st.path_edit = TextEdit::new("");
        st.entries.clear();
        st.profiles.clear();
        st.form = InlineForm::None;
    }
    load_profiles_and_dir(s, true);
    tx.instant();
}

pub(super) fn select_mode(s: &mut App, mode: ConnectionMode, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.mode = mode;
        st.path.clear();
        st.path_edit = TextEdit::new("");
        st.entries.clear();
        st.form = InlineForm::None;
    }
    load_profiles_and_dir(s, false);
    tx.instant();
}

pub(super) fn navigate_to(s: &mut App, path: String, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.path = path.clone();
        st.path_edit = TextEdit::new(&path);
    }
    load_profiles_and_dir(s, false);
    tx.instant();
}

pub(super) fn navigate_up(s: &mut App, tx: &mut Tx) {
    let Some(cur) = modal_state(s).map(|st| st.path.clone()) else {
        return;
    };
    navigate_to(s, rpc::parent_path(&cur), tx);
}

pub(super) fn submit_path_edit(s: &mut App, tx: &mut Tx) {
    let Some(target) = modal_state(s).map(|st| st.path_edit.text.trim().to_owned()) else {
        return;
    };
    navigate_to(s, target, tx);
}

pub(super) fn refresh(s: &mut App, tx: &mut Tx) {
    load_profiles_and_dir(s, true);
    tx.instant();
}

pub(super) fn toggle_ssh_form(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.form = match st.form {
            InlineForm::AddSshHost(_) => InlineForm::None,
            _ => InlineForm::AddSshHost(SshForm::default()),
        };
    }
    tx.instant();
}

pub(super) fn toggle_new_folder(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.form = match st.form {
            InlineForm::NewFolder(_) => InlineForm::None,
            _ => InlineForm::NewFolder(TextEdit::new("")),
        };
    }
    tx.instant();
}

pub(super) fn close_inline_form(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.form = InlineForm::None;
    }
    tx.instant();
}

pub(super) fn submit_ssh_form(s: &mut App, save: bool, tx: &mut Tx) {
    let Some((server_key, name, host, port_raw, user, identity_file)) = modal_state(s).and_then(|st| {
        let InlineForm::AddSshHost(form) = &st.form else {
            return None;
        };
        Some((
            st.server.clone(),
            form.name.text.trim().to_owned(),
            form.host.text.trim().to_owned(),
            form.port.text.trim().to_owned(),
            form.user.text.trim().to_owned(),
            form.identity_file.text.trim().to_owned(),
        ))
    }) else {
        return;
    };

    if host.is_empty() {
        s.toast_fail("SSH host required".to_owned(), "Enter a hostname or IP address.".to_owned());
        return;
    }
    let port = if port_raw.is_empty() {
        None
    } else {
        match port_raw.parse::<u16>().ok().filter(|p| *p >= 1) {
            Some(p) => Some(p),
            None => {
                s.toast_fail("Invalid port".to_owned(), "Port must be a number between 1 and 65535.".to_owned());
                return;
            }
        }
    };
    let user_opt = (!user.is_empty()).then_some(user);
    let identity_opt = (!identity_file.is_empty()).then_some(identity_file);

    if !save {
        select_mode(
            s,
            ConnectionMode::SshAdHoc { host, port, user: user_opt, identity_file: identity_opt },
            tx,
        );
        return;
    }

    let Some((srv, _)) = resolve_server(s, &server_key) else {
        s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
        return;
    };
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-save-profile".into()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::save_profile(
                &srv,
                &name,
                &host,
                port,
                user_opt.as_deref(),
                identity_opt.as_deref(),
            ));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| match res {
                Ok((profile, profiles)) => {
                    if let Some(st) = open_state_mut(s) {
                        st.profiles = profiles;
                        st.form = InlineForm::None;
                    }
                    s.toast_succeed("SSH host saved".to_owned(), format!("Connected to {}.", profile.name));
                    select_mode(s, ConnectionMode::SshProfile(profile.id), tx);
                }
                Err(err) => s.toast_fail("Could not save SSH host".to_owned(), err.into_message()),
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, name, host, port, user_opt, identity_opt, deliver);
    }
    tx.instant();
}

pub(super) fn submit_new_folder(s: &mut App, tx: &mut Tx) {
    let Some((server_key, mode, cur_path, folder_name)) = modal_state(s).and_then(|st| {
        let InlineForm::NewFolder(edit) = &st.form else {
            return None;
        };
        Some((st.server.clone(), st.mode.clone(), st.path.clone(), edit.text.trim().to_owned()))
    }) else {
        return;
    };
    if folder_name.is_empty() || folder_name.contains(['/', '\\']) {
        s.toast_fail("Invalid folder name".to_owned(), "Enter a folder name without slashes.".to_owned());
        return;
    }
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
        return;
    };
    if let Some(st) = open_state_mut(s) {
        st.transfer = TransferState::CreatingFolder;
        st.form = InlineForm::None;
    }
    let remote_path = rpc::join_remote_path(&cur_path, &folder_name);
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-mkdir".into()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::create_folder(&srv, &mode, &remote_path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(st) = open_state_mut(s) {
                    st.transfer = TransferState::Idle;
                }
                match res {
                    Ok(_) => {
                        s.toast_succeed("Folder created".to_owned(), format!("Created {folder_name}."));
                        load_profiles_and_dir(s, false);
                    }
                    Err(err) => s.toast_fail("Could not create folder".to_owned(), err.into_message()),
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, mode, remote_path, deliver);
    }
    tx.instant();
}

pub(super) fn start_upload(s: &mut App, tx: &mut Tx) {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = tx;
        s.toast_fail("Desktop only".to_owned(), "File uploads from disk require the native desktop app.".to_owned());
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some((server_key, mode, remote_dir)) = modal_state(s).map(|st| {
            (st.server.clone(), st.mode.clone(), st.path.clone())
        }) else {
            return;
        };
        let options = FileDialogOptions { title: "Select file to upload".to_owned(), ..Default::default() };
        tx.open_file(options, move |s: &mut App, answer, tx: &mut Tx| {
            let Ok(Some(local_path)) = answer else {
                return;
            };
            let file_name = local_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("upload.bin")
                .to_owned();
            let Some((srv, _)) = resolve_server(s, &server_key) else {
                s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
                return;
            };
            if let Some(st) = open_state_mut(s) {
                st.transfer = TransferState::Uploading(file_name.clone());
            }
            let deliver = s.deliverer();
            let mode_clone = mode.clone();
            let dir_clone = remote_dir.clone();
            let name_clone = file_name.clone();
            let _ = std::thread::Builder::new().name("sftp-upload".into()).spawn(move || {
                let outcome: Result<String, String> = std::fs::read(&local_path)
                    .map_err(|e| format!("Could not read local file: {e}"))
                    .and_then(|bytes| {
                        opencode_kit::async_task::block_on_fast(rpc::upload_file(
                            &srv,
                            &mode_clone,
                            &dir_clone,
                            &name_clone,
                            &bytes,
                        ))
                        .map_err(RpcError::into_message)
                    });
                deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                    if let Some(st) = open_state_mut(s) {
                        st.transfer = TransferState::Idle;
                    }
                    match outcome {
                        Ok(_) => {
                            s.toast_succeed("File uploaded".to_owned(), format!("Uploaded {file_name}."));
                            load_profiles_and_dir(s, false);
                        }
                        Err(err) => s.toast_fail("Upload failed".to_owned(), err),
                    }
                    tx.instant();
                }));
            });
            tx.instant();
        });
    }
}

pub(super) fn start_download(s: &mut App, remote_path: String, file_name: String, tx: &mut Tx) {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (remote_path, file_name, tx);
        s.toast_fail("Desktop only".to_owned(), "Saving files to disk requires the native desktop app.".to_owned());
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some((server_key, mode)) = modal_state(s).map(|st| (st.server.clone(), st.mode.clone())) else {
            return;
        };
        let Some((srv, _)) = resolve_server(s, &server_key) else {
            s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
            return;
        };
        if let Some(st) = open_state_mut(s) {
            st.transfer = TransferState::Downloading(file_name.clone());
        }
        let deliver = s.deliverer();
        let _ = std::thread::Builder::new().name("sftp-download".into()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::download_file(&srv, &mode, &remote_path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(st) = open_state_mut(s) {
                    st.transfer = TransferState::Idle;
                }
                match res {
                    Ok((suggested_name, bytes)) => {
                        let options = FileDialogOptions {
                            title: "Save downloaded file".to_owned(),
                            file_name: Some(suggested_name.clone()),
                            ..Default::default()
                        };
                        tx.save_file(options, move |s: &mut App, answer, tx: &mut Tx| {
                            if let Ok(Some(dest)) = answer {
                                match std::fs::write(&dest, &bytes) {
                                    Ok(()) => s.toast_succeed(
                                        "File downloaded".to_owned(),
                                        format!("Saved {suggested_name}."),
                                    ),
                                    Err(e) => s.toast_fail(
                                        "Could not save file".to_owned(),
                                        format!("Failed to write file: {e}"),
                                    ),
                                }
                                tx.instant();
                            }
                        });
                    }
                    Err(err) => s.toast_fail("Download failed".to_owned(), err.into_message()),
                }
                tx.instant();
            }));
        });
        tx.instant();
    }
}

pub(super) fn install_plugin(s: &mut App, tx: &mut Tx) {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = tx;
        s.toast_fail("Desktop only".to_owned(), "Installing plugins requires the native desktop app.".to_owned());
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some(server_key) = modal_state(s).map(|st| st.server.clone()) else {
            return;
        };
        let Some((srv, is_local)) = resolve_server(s, &server_key) else {
            s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
            return;
        };
        if let Some(st) = open_state_mut(s) {
            st.load = LoadState::InstallingPlugin;
        }
        let active_dir = crate::settings::SettingsHost::active_session_directory(s)
            .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()));
        let deliver = s.deliverer();
        let _ = std::thread::Builder::new().name("sftp-plugin-install".into()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::install_sftp_plugin(
                is_local,
                &srv,
                active_dir.as_deref(),
            ));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                match res {
                    Ok(()) => {
                        s.toast_succeed(
                            "SFTP plugin installed".to_owned(),
                            "Refreshing file browser…".to_owned(),
                        );
                        load_profiles_and_dir(s, true);
                    }
                    Err(err) => {
                        if let Some(st) = open_state_mut(s) {
                            st.load = LoadState::PluginMissing;
                        }
                        s.toast_fail("Could not install SFTP plugin".to_owned(), err);
                    }
                }
                tx.instant();
            }));
        });
        tx.instant();
    }
}

fn load_profiles_and_dir(s: &mut App, fetch_profiles: bool) {
    let Some((server_key, mode, path, generation)) = open_state_mut(s).map(|st| {
        st.generation = st.generation.wrapping_add(1);
        st.load = LoadState::Loading;
        (st.server.clone(), st.mode.clone(), st.path.clone(), st.generation)
    }) else {
        return;
    };
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        if let Some(st) = open_state_mut(s)
            && st.generation == generation
        {
            st.load = LoadState::Error("This server is not connected.".to_owned());
        }
        return;
    };
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-list".into()).spawn(move || {
            let profiles_res = if fetch_profiles {
                Some(opencode_kit::async_task::block_on_fast(rpc::list_profiles(&srv)))
            } else {
                None
            };
            let list_res = opencode_kit::async_task::block_on_fast(rpc::list_dir(&srv, &mode, &path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                apply_load(s, generation, profiles_res, list_res, tx);
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let fut = async move {
            let profiles_res = if fetch_profiles {
                Some(rpc::list_profiles(&srv).await)
            } else {
                None
            };
            let list_res = rpc::list_dir(&srv, &mode, &path).await;
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                apply_load(s, generation, profiles_res, list_res, tx);
            }));
        };
        let _ = opencode_kit::async_task::spawn_async("sftp-list", fut);
    }
}

fn apply_load(
    s: &mut App,
    generation: u64,
    profiles_res: Option<Result<Vec<SftpProfile>, RpcError>>,
    list_res: Result<(String, Vec<SftpEntry>), RpcError>,
    tx: &mut Tx,
) {
    let Some(st) = open_state_mut(s) else {
        return;
    };
    if st.generation != generation {
        return;
    }
    if let Some(Ok(profiles)) = profiles_res {
        st.profiles = profiles;
    }
    match list_res {
        Ok((resolved_path, entries)) => {
            st.path = resolved_path.clone();
            st.path_edit = TextEdit::new(&resolved_path);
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

pub(super) fn open_host_menu(s: &mut App, tx: &mut Tx) {
    let Some((mode, profiles)) = modal_state(s).map(|st| (st.mode.clone(), st.profiles.clone())) else {
        return;
    };
    let mut menu = Menu::new("Connection").align(Align::End).min_width(220.0).gap(6.0);
    menu = menu.item(Item::new("__server__", "Direct server").checked(matches!(mode, ConnectionMode::Server)));
    for prof in &profiles {
        let checked = matches!(&mode, ConnectionMode::SshProfile(id) if id == &prof.id);
        let subtitle = if prof.source == "ssh_config" {
            format!("{} (SSH config)", prof.name)
        } else {
            prof.name.clone()
        };
        menu = menu.item(Item::new(prof.id.clone(), subtitle).checked(checked));
    }
    popup::open(s, menu, HOST_ANCHOR, tx, |s: &mut App, picked, tx| {
        let Some(id) = picked else {
            return;
        };
        if id == "__server__" {
            select_mode(s, ConnectionMode::Server, tx);
        } else {
            select_mode(s, ConnectionMode::SshProfile(id.to_owned()), tx);
        }
    });
}

fn key_handler(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !is_open(s) {
        return false;
    }
    if ev.key == Key::Escape {
        if modal_state(s).is_some_and(|st| !matches!(st.form, InlineForm::None)) {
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
            .describe("Browse, upload, and download files over SFTP or connected servers")
            .slash("sftp"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view::render(s, p, cx)
                })
                .with_key(key_handler)
                .with_dismiss(|s, tx| close(s, tx)),
        );
    }
}
