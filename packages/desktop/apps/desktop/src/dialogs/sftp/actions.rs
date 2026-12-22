//! User actions for the `/sftp` modal: context menus, copy path, auto-named folder creation,
//! inline rename with active-session safety warning, uploads, downloads, and plugin install.

use opencode_kernel::AppFeedback as _;
use opencode_kit::servers::ServerKey;
use opencode_ui::popup::{self, Item, Menu, PopupAnchor};
use rune::{FileDialogOptions, PointerPress, TextEdit, Tx};
use rune_theme_opencode::icons as ic;

use crate::App;
use super::rpc::{self, RpcError, SftpEntry};
use super::viewer::{PreviewState, is_previewable_file, open_file_preview};
use super::{
    InlineForm, LoadState, TransferState, load_dir, load_dir_then_rename, modal_state, navigate_to,
    open_state_mut, resolve_server, session_server,
};

pub(super) fn copy_path(s: &mut App, path: String, tx: &mut Tx) {
    tx.copy(path.clone());
    s.toast_succeed("Path copied".to_owned(), path);
    tx.instant();
}

fn next_new_folder_name(entries: &[SftpEntry]) -> String {
    let taken = |candidate: &str| entries.iter().any(|e| e.name.eq_ignore_ascii_case(candidate));
    if !taken("New folder") {
        return "New folder".to_owned();
    }
    let mut n = 2u32;
    loop {
        let candidate = format!("New folder {n}");
        if !taken(&candidate) {
            return candidate;
        }
        n = n.saturating_add(1);
    }
}

pub(super) fn create_new_folder(s: &mut App, tx: &mut Tx) {
    let Some((server_key, current_dir, folder_name)) = modal_state(s).map(|st| {
        (
            st.server.clone(),
            st.path.clone(),
            next_new_folder_name(&st.entries),
        )
    }) else {
        return;
    };
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
        return;
    };
    let remote_path = rpc::join_remote_path(&current_dir, &folder_name);
    if let Some(st) = open_state_mut(s) {
        st.transfer = TransferState::CreatingFolder;
        st.form = InlineForm::None;
    }
    tx.instant();
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-mkdir".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::create_folder(&srv, &remote_path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(st) = open_state_mut(s) {
                    st.transfer = TransferState::Idle;
                }
                match res {
                    Ok(created_path) => {
                        load_dir_then_rename(s, created_path);
                    }
                    Err(RpcError::PluginMissing) => {
                        if let Some(st) = open_state_mut(s) {
                            st.load = LoadState::PluginMissing;
                        }
                    }
                    Err(RpcError::Message(msg)) => s.toast_fail("Could not create folder".to_owned(), msg),
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, remote_path, deliver);
    }
}

fn is_active_session_folder(s: &App, server: &ServerKey, target_path: &str) -> bool {
    if !crate::servers::runtime::same_peer_key(server, &session_server(s)) {
        return false;
    }
    let Some(session_dir) = crate::settings::SettingsHost::active_session_directory(s) else {
        return false;
    };
    fn norm(p: &str) -> &str {
        p.trim().trim_end_matches(['/', '\\'])
    }
    let sess = norm(&session_dir);
    let target = norm(target_path);
    if sess.is_empty() || target.is_empty() {
        return false;
    }
    sess == target
        || sess
            .strip_prefix(target)
            .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

pub(super) fn request_rename(s: &mut App, path: String, name: String, is_dir: bool, tx: &mut Tx) {
    let Some(server) = modal_state(s).map(|st| st.server.clone()) else {
        return;
    };
    let warn = is_dir && is_active_session_folder(s, &server, &path);
    if let Some(st) = open_state_mut(s) {
        st.form = if warn {
            InlineForm::RenameWarning {
                path,
                original_name: name,
                is_dir,
            }
        } else {
            InlineForm::Rename {
                path,
                edit: TextEdit::new(&name),
                original_name: name,
                is_dir,
            }
        };
    }
    tx.instant();
}

pub(super) fn confirm_rename_warning(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s)
        && let InlineForm::RenameWarning { path, original_name, is_dir } = std::mem::take(&mut st.form)
    {
        st.form = InlineForm::Rename {
            path,
            edit: TextEdit::new(&original_name),
            original_name,
            is_dir,
        };
    }
    tx.instant();
}

pub(super) fn submit_rename(s: &mut App, tx: &mut Tx) {
    let Some((server_key, old_path, original_name, new_name)) = modal_state(s).and_then(|st| {
        let InlineForm::Rename { path, original_name, edit, .. } = &st.form else {
            return None;
        };
        Some((
            st.server.clone(),
            path.clone(),
            original_name.clone(),
            edit.text.trim().to_owned(),
        ))
    }) else {
        return;
    };
    if new_name.is_empty() || new_name == "." || new_name == ".." || new_name.contains(['/', '\\', '\0']) {
        s.toast_fail("Invalid name".to_owned(), "Enter a name without slashes.".to_owned());
        tx.instant();
        return;
    }
    if new_name == original_name {
        if let Some(st) = open_state_mut(s) {
            st.form = InlineForm::None;
        }
        tx.instant();
        return;
    }
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
        return;
    };
    let parent = rpc::parent_path(&old_path);
    let new_path = rpc::join_remote_path(&parent, &new_name);
    if let Some(st) = open_state_mut(s) {
        st.transfer = TransferState::Renaming(original_name);
        st.form = InlineForm::None;
    }
    tx.instant();
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-rename".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::rename_entry(&srv, &old_path, &new_path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                if let Some(st) = open_state_mut(s) {
                    st.transfer = TransferState::Idle;
                }
                match res {
                    Ok(resolved_new) => {
                        if let Some(st) = open_state_mut(s)
                            && let PreviewState::Ready(doc) = &mut st.preview
                            && doc.path == old_path
                        {
                            doc.path = resolved_new;
                            doc.name = new_name.clone();
                        }
                        s.toast_succeed("Renamed".to_owned(), format!("Renamed to {new_name}."));
                        load_dir(s);
                    }
                    Err(RpcError::PluginMissing) => {
                        if let Some(st) = open_state_mut(s) {
                            st.load = LoadState::PluginMissing;
                        }
                    }
                    Err(RpcError::Message(msg)) => s.toast_fail("Could not rename".to_owned(), msg),
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, old_path, new_path, deliver);
    }
}

pub(super) fn open_folder_menu(s: &mut App, path: String, name: String, ev: PointerPress, tx: &mut Tx) {
    let busy = modal_state(s).is_some_and(|st| !matches!(st.transfer, TransferState::Idle));
    let menu = Menu::new("Folder")
        .min_width(180.0)
        .item(Item::new("open", "Open folder"))
        .item(
            Item::new("download", "Download folder…")
                .icon(&ic::DOWNLOAD)
                .enabled(!busy),
        )
        .item(Item::new("copy", "Copy path").icon(&ic::COPY))
        .item(Item::new("rename", "Rename").enabled(!busy));
    let anchor = PopupAnchor::Point(ev.x, ev.y);
    popup::open(s, menu, anchor, tx, move |s: &mut App, picked, tx| match picked.as_deref() {
        Some("open") => navigate_to(s, path.clone(), tx),
        Some("download") => start_download_folder(s, path.clone(), name.clone(), tx),
        Some("copy") => copy_path(s, path.clone(), tx),
        Some("rename") => request_rename(s, path.clone(), name.clone(), true, tx),
        _ => {}
    });
}

pub(super) fn open_file_menu(s: &mut App, path: String, name: String, ev: PointerPress, tx: &mut Tx) {
    let busy = modal_state(s).is_some_and(|st| !matches!(st.transfer, TransferState::Idle));
    let mut menu = Menu::new("File").min_width(180.0);
    if is_previewable_file(&name) {
        menu = menu.item(Item::new("view", "View file"));
    }
    menu = menu
        .item(Item::new("download", "Download").icon(&ic::DOWNLOAD).enabled(!busy))
        .item(Item::new("copy", "Copy path").icon(&ic::COPY))
        .item(Item::new("rename", "Rename").enabled(!busy));
    let anchor = PopupAnchor::Point(ev.x, ev.y);
    popup::open(s, menu, anchor, tx, move |s: &mut App, picked, tx| match picked.as_deref() {
        Some("view") => open_file_preview(s, path.clone(), name.clone(), tx),
        Some("download") => start_download(s, path.clone(), name.clone(), tx),
        Some("copy") => copy_path(s, path.clone(), tx),
        Some("rename") => request_rename(s, path.clone(), name.clone(), false, tx),
        _ => {}
    });
}

pub(super) fn start_upload(s: &mut App, tx: &mut Tx) {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some((server_key, remote_dir)) = modal_state(s).map(|st| (st.server.clone(), st.path.clone())) else {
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
            tx.instant();
            let deliver = s.deliverer();
            let dir = remote_dir.clone();
            let _ = std::thread::Builder::new().name("sftp-upload".to_owned()).spawn(move || {
                let res = std::fs::read(&local_path)
                    .map_err(|e| RpcError::Message(format!("Could not read local file: {e}")))
                    .and_then(|bytes| {
                        opencode_kit::async_task::block_on_fast(rpc::upload_file(&srv, &dir, &file_name, &bytes))
                    });
                deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                    if let Some(st) = open_state_mut(s) {
                        st.transfer = TransferState::Idle;
                    }
                    match res {
                        Ok(_) => {
                            s.toast_succeed("File uploaded".to_owned(), format!("Uploaded {file_name}."));
                            load_dir(s);
                        }
                        Err(RpcError::PluginMissing) => {
                            if let Some(st) = open_state_mut(s) {
                                st.load = LoadState::PluginMissing;
                            }
                        }
                        Err(RpcError::Message(msg)) => s.toast_fail("Upload failed".to_owned(), msg),
                    }
                    tx.instant();
                }));
            });
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        s.toast_fail("Not available in browser".to_owned(), "File uploads require the native desktop app.".to_owned());
        tx.instant();
    }
}

pub(super) fn start_download(s: &mut App, remote_path: String, file_name: String, tx: &mut Tx) {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some(server_key) = modal_state(s).map(|st| st.server.clone()) else {
            return;
        };
        let Some((srv, _)) = resolve_server(s, &server_key) else {
            s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
            return;
        };
        if let Some(st) = open_state_mut(s) {
            st.transfer = TransferState::Downloading(file_name.clone());
        }
        tx.instant();
        let deliver = s.deliverer();
        let _ = std::thread::Builder::new().name("sftp-download".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::download_file(&srv, &remote_path));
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
                                        format!("Failed to write {}: {e}", dest.display()),
                                    ),
                                }
                                tx.instant();
                            }
                        });
                    }
                    Err(RpcError::PluginMissing) => {
                        if let Some(st) = open_state_mut(s) {
                            st.load = LoadState::PluginMissing;
                        }
                    }
                    Err(RpcError::Message(msg)) => s.toast_fail("Download failed".to_owned(), msg),
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (remote_path, file_name);
        s.toast_fail("Not available in browser".to_owned(), "File downloads require the native desktop app.".to_owned());
        tx.instant();
    }
}

pub(super) fn start_download_folder(s: &mut App, remote_path: String, folder_name: String, tx: &mut Tx) {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some(server_key) = modal_state(s).map(|st| st.server.clone()) else {
            return;
        };
        let options = FileDialogOptions {
            title: format!("Download {folder_name} to…"),
            ..Default::default()
        };
        tx.open_folder(options, move |s: &mut App, answer, tx: &mut Tx| {
            let Ok(Some(dest_parent)) = answer else {
                return;
            };
            let Some((srv, _)) = resolve_server(s, &server_key) else {
                s.toast_fail("Server disconnected".to_owned(), "Connect to a server first.".to_owned());
                return;
            };
            if let Some(st) = open_state_mut(s) {
                st.transfer = TransferState::Downloading(folder_name.clone());
            }
            tx.instant();
            let deliver = s.deliverer();
            let remote = remote_path.clone();
            let fallback_name = folder_name.clone();
            let _ = std::thread::Builder::new().name("sftp-download-folder".to_owned()).spawn(move || {
                let res = opencode_kit::async_task::block_on_fast(rpc::download_folder(&srv, &remote))
                    .and_then(|(name, entries)| {
                        let root_name = if name.is_empty() { fallback_name } else { name };
                        let (count, dir) = rpc::write_folder_entries(&dest_parent, &root_name, &entries)?;
                        Ok((root_name, count, dir))
                    });
                deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                    if let Some(st) = open_state_mut(s) {
                        st.transfer = TransferState::Idle;
                    }
                    match res {
                        Ok((name, count, dir)) => s.toast_succeed(
                            "Folder downloaded".to_owned(),
                            format!("Saved {name} ({count} files) to {}.", dir.display()),
                        ),
                        Err(RpcError::PluginMissing) => {
                            if let Some(st) = open_state_mut(s) {
                                st.load = LoadState::PluginMissing;
                            }
                        }
                        Err(RpcError::Message(msg)) => s.toast_fail("Folder download failed".to_owned(), msg),
                    }
                    tx.instant();
                }));
            });
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (remote_path, folder_name);
        s.toast_fail("Not available in browser".to_owned(), "Folder downloads require the native desktop app.".to_owned());
        tx.instant();
    }
}

pub(super) fn install_plugin(s: &mut App, tx: &mut Tx) {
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
        tx.instant();
        let active_dir = crate::settings::SettingsHost::active_session_directory(s)
            .or_else(|| s.projects.first().map(|p| p.directory.as_str().to_owned()).filter(|d| !d.is_empty()));
        let deliver = s.deliverer();
        let _ = std::thread::Builder::new().name("sftp-install-plugin".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::install_sftp_plugin(
                is_local,
                &srv,
                active_dir.as_deref(),
            ));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                match res {
                    Ok(()) => {
                        s.toast_succeed("SFTP plugin installed".to_owned(), "Refreshing file browser…".to_owned());
                        load_dir(s);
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
    }
    #[cfg(target_arch = "wasm32")]
    {
        s.toast_fail("Not available in browser".to_owned(), "Install the SFTP plugin from the desktop app.".to_owned());
        tx.instant();
    }
}
