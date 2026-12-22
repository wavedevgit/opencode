//! View rendering for the `/sftp` File Transfer modal.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::MenuButton as _;
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::{self, DialogKind, DialogSize, Fit, dialog_card, dialog_window, sized_modal};
use rune::{Cx, El, TextStyle, Tx, col, el, icon, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Select, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use super::actions::{
    confirm_rename_warning, create_new_folder, install_plugin, open_file_menu, open_folder_menu,
    start_download, start_upload, submit_rename,
};
use super::rpc::{SftpEntry, format_size};
use super::viewer::{open_file_preview, render_preview};
use super::{
    InlineForm, LoadState, OpenState, SERVER_ANCHOR, TransferState, close, close_inline_form,
    modal_state, navigate_to, navigate_up, open_server_menu, open_state_mut, refresh,
    submit_path_edit,
};

const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);
const ROW_NAME: TextStyle = TextStyle::new(13.0, 450.0).lh(18.0);
const META: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0);
const INPUT_STYLE: TextStyle = TextStyle::new(13.0, 400.0).lh(18.0);

fn rename_warning_banner(name: &str, p: &Pal) -> El {
    let k = &kit(p);
    col()
        .key("sftp-rename-warning")
        .w_full()
        .px(16.0)
        .pb(10.0)
        .child(
            col()
                .w_full()
                .padding(12.0)
                .radius(8.0)
                .fill(p.layer1)
                .box_shadow(Pal::ring_in(p.danger))
                .gap(8.0)
                .child(
                    text(format!("Renaming \"{name}\" may break your active session"))
                        .font(ROW_NAME)
                        .color(p.danger)
                        .wrap()
                        .w_full(),
                )
                .child(
                    text("Your current session is running inside this folder. Renaming it will break the session — it's safer to ask the agent to rename it instead.")
                        .font(META)
                        .color(p.muted)
                        .wrap()
                        .w_full(),
                )
                .child(
                    row()
                        .gap(8.0)
                        .child(
                            widgets::button("Cancel", ButtonVariant::Contrast)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut App, tx: &mut Tx| close_inline_form(s, tx))
                                .build(k)
                                .key("sftp-rename-warn-cancel"),
                        )
                        .child(
                            widgets::button("Rename anyway", ButtonVariant::Neutral)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut App, tx: &mut Tx| confirm_rename_warning(s, tx))
                                .build(k)
                                .key("sftp-rename-warn-confirm"),
                        ),
                ),
        )
}

fn inline_rename_row(entry: &SftpEntry, edit: &rune::TextEdit, idx: usize, p: &Pal) -> El {
    let k = &kit(p);
    let glyph = if entry.is_dir { &ic::FOLDER } else { &ic::FILE_DOCUMENT };
    let icon_color = if entry.is_dir { p.icon } else { p.icon_muted };
    let input = TextInput::new(edit)
        .placeholder("Name")
        .label("Rename item")
        .spellcheck(false)
        .width(None)
        .height(28.0)
        .text_style(INPUT_STYLE)
        .selection_style(p.field_selection)
        .on_edit_opt(|s: &mut App| {
            let st = open_state_mut(s)?;
            match &mut st.form {
                InlineForm::Rename { edit, .. } => Some(edit),
                _ => None,
            }
        })
        .on_change(|_: &mut App, tx: &mut Tx| tx.instant())
        .on_submit(|s: &mut App, tx: &mut Tx| submit_rename(s, tx))
        .build(k)
        .autofocus();

    row()
        .key(format!("sftp-entry-rename-{idx}"))
        .w_full()
        .px(12.0)
        .py(6.0)
        .radius(6.0)
        .fill(p.layer2)
        .center_y()
        .gap(8.0)
        .child(icon(glyph, 16.0).color(icon_color))
        .child(col().grow(1.0).shrink().min_w(0.0).child(input))
        .child(
            widgets::button("Rename", ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App, tx: &mut Tx| submit_rename(s, tx))
                .build(k)
                .key("sftp-rename-save"),
        )
        .child(
            widgets::button("Cancel", ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App, tx: &mut Tx| close_inline_form(s, tx))
                .build(k)
                .key("sftp-rename-cancel"),
        )
}

fn entry_row(entry: &SftpEntry, idx: usize, busy: bool, selected: bool, p: &Pal) -> El {
    let k = &kit(p);
    let glyph = if entry.is_dir { &ic::FOLDER } else { &ic::FILE_DOCUMENT };
    let icon_color = if entry.is_dir { p.icon } else { p.icon_muted };

    if entry.is_dir {
        let next_path = entry.path.clone();
        let menu_path = entry.path.clone();
        let menu_name = entry.name.clone();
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
            .on_secondary_press(move |s: &mut App, ev: rune::PointerPress, tx: &mut Tx| {
                open_folder_menu(s, menu_path.clone(), menu_name.clone(), ev, tx);
            })
            .child(icon(glyph, 16.0).color(icon_color))
            .child(text(entry.name.clone()).font(ROW_NAME).color(p.text).grow(1.0).truncate())
            .child(text("Folder").font(META).color(p.faint));
    }

    let view_path = entry.path.clone();
    let view_name = entry.name.clone();
    let menu_path = entry.path.clone();
    let menu_name = entry.name.clone();
    let dl_path = entry.path.clone();
    let dl_name = entry.name.clone();
    let dl_btn = widgets::button("Download", ButtonVariant::Neutral)
        .icon(&ic::DOWNLOAD)
        .control_size(ControlSize::Small)
        .disabled(busy)
        .on_press(move |s: &mut App, tx: &mut Tx| start_download(s, dl_path.clone(), dl_name.clone(), tx))
        .build(k)
        .key(format!("sftp-entry-dl-{idx}"));

    let mut base = row()
        .key(format!("sftp-entry-file-{idx}"))
        .w_full()
        .px(12.0)
        .py(7.0)
        .radius(6.0)
        .center_y()
        .gap(10.0)
        .hover(p.hover)
        .press(p.pressed)
        .role("button")
        .label(format!("View file {}", entry.name))
        .on_press(move |s: &mut App, tx: &mut Tx| open_file_preview(s, view_path.clone(), view_name.clone(), tx))
        .on_secondary_press(move |s: &mut App, ev: rune::PointerPress, tx: &mut Tx| {
            open_file_menu(s, menu_path.clone(), menu_name.clone(), ev, tx);
        });
    if selected {
        base = base.fill(p.layer2);
    }
    base.child(icon(glyph, 16.0).color(icon_color))
        .child(text(entry.name.clone()).font(ROW_NAME).color(p.text).grow(1.0).truncate())
        .child(text(format_size(entry.size)).font(META).color(p.muted))
        .child(dl_btn)
}

fn body_content(st: &OpenState, p: &Pal) -> El {
    let k = &kit(p);
    let busy = !matches!(st.transfer, TransferState::Idle);
    let active_preview = st.preview.active_path();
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
                if let InlineForm::Rename { path, edit, .. } = &st.form
                    && *path == entry.path
                {
                    list = list.child(inline_rename_row(entry, edit, idx, p));
                } else {
                    let selected = !entry.is_dir && active_preview == Some(entry.path.as_str());
                    list = list.child(entry_row(entry, idx, busy, selected, p));
                }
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
    header = header.child(close_btn);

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
        .child(col().grow(1.0).shrink().min_w(0.0).child(path_input))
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
                .disabled(loading || busy || !matches!(st.load, LoadState::Ready))
                .on_press(|s: &mut App, tx: &mut Tx| create_new_folder(s, tx))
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
        TransferState::Renaming(name) => Some(format!("Renaming {name}…")),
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

    let main_area = if let Some(preview_pane) = render_preview(s, st, p) {
        row()
            .key("sftp-split-area")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .child(col().grow(0.36).shrink().min_w(260.0).h_full().min_h(0.0).child(scroll_body))
            .child(el().w(1.0).h_full().fill(p.border_muted))
            .child(col().grow(1.0).shrink().min_w(0.0).h_full().min_h(0.0).child(preview_pane))
    } else {
        scroll_body
    };

    let mut card = dialog_card(p, DialogKind::Form)
        .key("sftp-dialog-card")
        .role("dialog")
        .label("SFTP File Transfer")
        .clip_soft(0.0)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| close(s, tx))
        .child(header)
        .child(toolbar);

    if let InlineForm::RenameWarning { original_name, .. } = &st.form {
        card = card.child(rename_warning_banner(original_name, p));
    }

    if let Some(banner) = transfer_banner {
        card = card.child(banner);
    }

    card = card.child(rule(1.0, p.border_muted)).child(main_area);

    sized_modal("sftp-dialog", p, DialogSize::Fullscreen, Fit::Fixed, dialog_window(cx, s.effective_zoom()), card)
}
