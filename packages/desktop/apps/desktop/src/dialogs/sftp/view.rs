//! View rendering for the `/sftp` File Transfer modal.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::MenuButton as _;
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::{self, DialogKind, DialogSize, Fit, dialog_card, dialog_window, sized_modal};
use rune::{Cx, El, TextStyle, Tx, col, icon, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Select, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use super::rpc::{ConnectionMode, SftpEntry, format_size};
use super::{
    HOST_ANCHOR, InlineForm, LoadState, OpenState, SERVER_ANCHOR, SshForm, TransferState, close,
    close_inline_form, install_plugin, modal_state, navigate_to, navigate_up, open_host_menu,
    open_server_menu, open_state_mut, refresh, start_download, start_upload, submit_new_folder,
    submit_path_edit, submit_ssh_form, toggle_new_folder, toggle_ssh_form,
};

const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);
const ROW_NAME: TextStyle = TextStyle::new(13.0, 450.0).lh(18.0);
const META: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0);
const INPUT_STYLE: TextStyle = TextStyle::new(13.0, 400.0).lh(18.0);

fn mode_label(st: &OpenState) -> String {
    match &st.mode {
        ConnectionMode::Server => "Direct server".to_owned(),
        ConnectionMode::SshProfile(id) => st
            .profiles
            .iter()
            .find(|p| p.id == *id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| "SSH host".to_owned()),
        ConnectionMode::SshAdHoc { host, user, .. } => match user {
            Some(u) => format!("{u}@{host}"),
            None => host.clone(),
        },
    }
}

fn ssh_form_view(form: &SshForm, p: &Pal) -> El {
    let k = &kit(p);
    let field = |edit: &rune::TextEdit,
                 placeholder: &str,
                 label: &str,
                 width: Option<f32>,
                 getter: fn(&mut SshForm) -> &mut rune::TextEdit| {
        TextInput::new(edit)
            .placeholder(placeholder)
            .label(label)
            .spellcheck(false)
            .width(width)
            .height(28.0)
            .text_style(INPUT_STYLE)
            .selection_style(p.field_selection)
            .on_edit_opt(move |s: &mut App| {
                let st = open_state_mut(s)?;
                match &mut st.form {
                    InlineForm::AddSshHost(f) => Some(getter(f)),
                    _ => None,
                }
            })
            .on_change(|_: &mut App, tx: &mut Tx| tx.instant())
            .on_submit(|s: &mut App, tx: &mut Tx| submit_ssh_form(s, true, tx))
            .build(k)
    };

    let host_row = row()
        .w_full()
        .gap(8.0)
        .child(field(&form.host, "Host (e.g. prod.example.com)", "SSH host", None, |f| &mut f.host))
        .child(field(&form.port, "Port (22)", "SSH port", Some(96.0), |f| &mut f.port));

    let auth_row = row()
        .w_full()
        .gap(8.0)
        .child(field(&form.user, "Username (optional)", "SSH user", None, |f| &mut f.user))
        .child(field(
            &form.identity_file,
            "Identity key (e.g. ~/.ssh/id_ed25519)",
            "SSH identity key",
            None,
            |f| &mut f.identity_file,
        ));

    let name_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(field(&form.name, "Label (optional)", "Profile label", None, |f| &mut f.name))
        .child(
            widgets::button("Connect once", ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut App, tx: &mut Tx| submit_ssh_form(s, false, tx))
                .build(k)
                .key("sftp-ssh-connect-once"),
        )
        .child(
            widgets::button("Save & Connect", ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut App, tx: &mut Tx| submit_ssh_form(s, true, tx))
                .build(k)
                .key("sftp-ssh-save-connect"),
        )
        .child(
            widgets::button("Cancel", ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut App, tx: &mut Tx| close_inline_form(s, tx))
                .build(k)
                .key("sftp-ssh-cancel"),
        );

    col()
        .key("sftp-ssh-form")
        .w_full()
        .px(16.0)
        .pb(12.0)
        .child(
            col()
                .w_full()
                .padding(12.0)
                .radius(8.0)
                .fill(p.layer1)
                .box_shadow(Pal::ring_in(p.border_muted))
                .gap(8.0)
                .child(text("Connect to an SSH host").font(ROW_NAME).color(p.text))
                .child(host_row)
                .child(auth_row)
                .child(name_row),
        )
}

fn new_folder_bar(edit: &rune::TextEdit, p: &Pal) -> El {
    let k = &kit(p);
    let input = TextInput::new(edit)
        .placeholder("New folder name")
        .label("New folder name")
        .spellcheck(false)
        .width(None)
        .height(28.0)
        .text_style(INPUT_STYLE)
        .selection_style(p.field_selection)
        .on_edit_opt(|s: &mut App| {
            let st = open_state_mut(s)?;
            match &mut st.form {
                InlineForm::NewFolder(ed) => Some(ed),
                _ => None,
            }
        })
        .on_change(|_: &mut App, tx: &mut Tx| tx.instant())
        .on_submit(|s: &mut App, tx: &mut Tx| submit_new_folder(s, tx))
        .build(k);

    row()
        .key("sftp-new-folder-bar")
        .w_full()
        .px(16.0)
        .pb(10.0)
        .gap(8.0)
        .center_y()
        .child(input)
        .child(
            widgets::button("Create folder", ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut App, tx: &mut Tx| submit_new_folder(s, tx))
                .build(k)
                .key("sftp-new-folder-confirm"),
        )
        .child(
            widgets::button("Cancel", ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut App, tx: &mut Tx| close_inline_form(s, tx))
                .build(k)
                .key("sftp-new-folder-cancel"),
        )
}

fn entry_row(entry: &SftpEntry, idx: usize, busy: bool, p: &Pal) -> El {
    let k = &kit(p);
    let glyph = if entry.is_dir { &ic::FOLDER } else { &ic::FILE_DOCUMENT };
    let icon_color = if entry.is_dir { p.icon } else { p.icon_muted };

    if entry.is_dir {
        let next_path = entry.path.clone();
        return row()
            .key(format!("sftp-entry-dir-{idx}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .radius(6.0)
            .center_y()
            .gap(10.0)
            .hover(p.hover)
            .press(p.pressed)
            .role("button")
            .label(format!("Open folder {}", entry.name))
            .on_press(move |s: &mut App, tx: &mut Tx| navigate_to(s, next_path.clone(), tx))
            .child(icon(glyph, 16.0).color(icon_color))
            .child(text(entry.name.clone()).font(ROW_NAME).color(p.text).grow(1.0).truncate())
            .child(text("Folder").font(META).color(p.faint));
    }

    let dl_path = entry.path.clone();
    let dl_name = entry.name.clone();
    let dl_btn = widgets::button("Download", ButtonVariant::Neutral)
        .icon(&ic::DOWNLOAD)
        .control_size(ControlSize::Small)
        .disabled(busy)
        .on_press(move |s: &mut App, tx: &mut Tx| start_download(s, dl_path.clone(), dl_name.clone(), tx))
        .build(k)
        .key(format!("sftp-entry-dl-{idx}"));

    row()
        .key(format!("sftp-entry-file-{idx}"))
        .w_full()
        .px(12.0)
        .py(7.0)
        .radius(6.0)
        .center_y()
        .gap(10.0)
        .child(icon(glyph, 16.0).color(icon_color))
        .child(text(entry.name.clone()).font(ROW_NAME).color(p.text).grow(1.0).truncate())
        .child(text(format_size(entry.size)).font(META).color(p.muted))
        .child(dl_btn)
}

fn body_content(st: &OpenState, p: &Pal) -> El {
    let k = &kit(p);
    let busy = !matches!(st.transfer, TransferState::Idle);
    match &st.load {
        LoadState::Loading => col()
            .w_full()
            .py(40.0)
            .center()
            .child(text("Loading folder…").font(widgets::BODY).color(p.muted)),
        LoadState::PluginMissing | LoadState::InstallingPlugin => {
            let installing = matches!(st.load, LoadState::InstallingPlugin);
            col()
                .w_full()
                .py(28.0)
                .px(16.0)
                .gap(12.0)
                .child(
                    col()
                        .w_full()
                        .padding(16.0)
                        .radius(8.0)
                        .fill(p.layer1)
                        .box_shadow(Pal::ring_in(p.border_muted))
                        .gap(10.0)
                        .child(text("SFTP plugin is not installed on this server").font(ROW_NAME).color(p.text))
                        .child(
                            text("Install the SFTP File Transfer plugin on this server to browse, upload, and download files.")
                                .font(widgets::BODY)
                                .color(p.muted)
                                .wrap()
                                .w_full(),
                        )
                        .child(
                            row().gap(8.0).child(
                                widgets::button(
                                    if installing { "Installing…" } else { "Install SFTP plugin" },
                                    ButtonVariant::Contrast,
                                )
                                .control_size(ControlSize::Regular)
                                .disabled(installing)
                                .on_press(|s: &mut App, tx: &mut Tx| install_plugin(s, tx))
                                .build(k)
                                .key("sftp-install-plugin"),
                            ),
                        ),
                )
        }
        LoadState::Error(msg) => col()
            .w_full()
            .py(24.0)
            .px(16.0)
            .gap(10.0)
            .child(text(msg.clone()).font(widgets::BODY).color(p.danger).wrap().w_full())
            .child(
                row().child(
                    widgets::button("Try again", ButtonVariant::Neutral)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut App, tx: &mut Tx| refresh(s, tx))
                        .build(k)
                        .key("sftp-retry"),
                ),
            ),
        LoadState::Ready if st.entries.is_empty() => col()
            .w_full()
            .py(40.0)
            .center()
            .child(text("This folder is empty.").font(widgets::BODY).color(p.muted)),
        LoadState::Ready => {
            let mut list = col().w_full().px(12.0).pb(16.0).gap(2.0);
            for (idx, entry) in st.entries.iter().enumerate() {
                if idx > 0 {
                    list = list.child(rule(1.0, p.border_muted));
                }
                list = list.child(entry_row(entry, idx, busy, p));
            }
            list
        }
    }
}

pub(super) fn render(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some(st) = modal_state(s) else {
        return Vec::new();
    };
    let k = &kit(p);
    let busy = !matches!(st.transfer, TransferState::Idle);
    let loading = matches!(st.load, LoadState::Loading | LoadState::InstallingPlugin);

    let servers = crate::servers::registry::visible(s);
    let server_label = crate::servers::runtime::label(&st.server);
    let server_picker = (servers.len() > 1).then(|| {
        Select::new(SERVER_ANCHOR, &[server_label.as_str()])
            .current(Some(&server_label))
            .label("OpenCode server".to_owned())
            .open(s.popup.open_at(SERVER_ANCHOR))
            .trigger(k)
            .key(SERVER_ANCHOR)
            .role("button")
            .menu_button(SERVER_ANCHOR, open_server_menu)
    });

    let host_label = mode_label(st);
    let host_picker = Select::new(HOST_ANCHOR, &[host_label.as_str()])
        .current(Some(&host_label))
        .label("Connection".to_owned())
        .open(s.popup.open_at(HOST_ANCHOR))
        .trigger(k)
        .key(HOST_ANCHOR)
        .role("button")
        .menu_button(HOST_ANCHOR, open_host_menu);

    let add_host_btn = widgets::button("SSH host", ButtonVariant::Neutral)
        .icon(&ic::PLUS)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut App, tx: &mut Tx| toggle_ssh_form(s, tx))
        .build(k)
        .key("sftp-add-ssh-host");

    let close_btn = widgets::button("Close", ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut App, tx: &mut Tx| close(s, tx))
        .build(k)
        .key("sftp-dialog-close");

    let mut header = row()
        .key("sftp-dialog-header")
        .w_full()
        .px(16.0)
        .pt(16.0)
        .pb(10.0)
        .gap(8.0)
        .center_y()
        .child(text("SFTP File Transfer").font(TITLE).color(p.text))
        .child(spacer());
    if let Some(sp) = server_picker {
        header = header.child(sp);
    }
    header = header.child(host_picker).child(add_host_btn).child(close_btn);

    let path_input = TextInput::new(&st.path_edit)
        .placeholder("Remote path")
        .label("Remote path")
        .spellcheck(false)
        .width(None)
        .height(28.0)
        .text_style(INPUT_STYLE)
        .selection_style(p.field_selection)
        .on_edit_opt(|s: &mut App| open_state_mut(s).map(|o| &mut o.path_edit))
        .on_change(|_: &mut App, tx: &mut Tx| tx.instant())
        .on_submit(|s: &mut App, tx: &mut Tx| submit_path_edit(s, tx))
        .build(k);

    let toolbar = row()
        .key("sftp-dialog-toolbar")
        .w_full()
        .px(16.0)
        .pb(10.0)
        .gap(6.0)
        .center_y()
        .child(
            widgets::button("Up", ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .disabled(loading)
                .on_press(|s: &mut App, tx: &mut Tx| navigate_up(s, tx))
                .build(k)
                .key("sftp-nav-up"),
        )
        .child(path_input)
        .child(
            widgets::button("Refresh", ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .disabled(loading)
                .on_press(|s: &mut App, tx: &mut Tx| refresh(s, tx))
                .build(k)
                .key("sftp-refresh"),
        )
        .child(
            widgets::button("New folder", ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .disabled(loading || busy)
                .on_press(|s: &mut App, tx: &mut Tx| toggle_new_folder(s, tx))
                .build(k)
                .key("sftp-new-folder"),
        )
        .child(
            widgets::button("Upload file", ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .disabled(loading || busy || !matches!(st.load, LoadState::Ready))
                .on_press(|s: &mut App, tx: &mut Tx| start_upload(s, tx))
                .build(k)
                .key("sftp-upload"),
        );

    let transfer_banner = match &st.transfer {
        TransferState::Idle => None,
        TransferState::Uploading(name) => Some(format!("Uploading {name}…")),
        TransferState::Downloading(name) => Some(format!("Downloading {name}…")),
        TransferState::CreatingFolder => Some("Creating folder…".to_owned()),
    }
    .map(|msg| {
        row()
            .key("sftp-transfer-banner")
            .w_full()
            .px(16.0)
            .pb(8.0)
            .child(text(msg).font(META).color(p.muted))
    });

    let scroll_body = scroller("sftp-dialog-scroll").hidden(
        col().w_full().grow(1.0).shrink().min_h(0.0),
        body_content(st, p),
    );

    let mut card = dialog_card(p, DialogKind::Form)
        .key("sftp-dialog-card")
        .role("dialog")
        .label("SFTP File Transfer")
        .clip_soft(0.0)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| close(s, tx))
        .child(header)
        .child(toolbar);

    match &st.form {
        InlineForm::AddSshHost(form) => card = card.child(ssh_form_view(form, p)),
        InlineForm::NewFolder(edit) => card = card.child(new_folder_bar(edit, p)),
        InlineForm::None => {}
    }

    if let Some(banner) = transfer_banner {
        card = card.child(banner);
    }

    card = card.child(rule(1.0, p.border_muted)).child(scroll_body);

    sized_modal("sftp-dialog", p, DialogSize::Large, Fit::Fixed, dialog_window(cx, s.effective_zoom()), card)
}
