//! Shared code and Markdown preview pane for the `/sftp` modal.
//!
//! Renders code/text files with `opencode_code_view::CodeViewer` and Markdown files with
//! `rune_kit::Markdown` (with a Source/Preview toggle). Browser-rendered and binary files are
//! intentionally excluded.

use opencode_code_view::{CodeDocState, CodeViewer};
use opencode_kernel::AppFeedback as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::scroller::scroller;
use opencode_ui::style::markdown_style;
use opencode_ui::widgets;
use rune::{El, TextStyle, Tx, col, el, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Markdown};
use rune_theme_opencode::icons as ic;

use crate::App;
use super::actions::{copy_path, start_download};
use super::rpc::{self, RpcError};
use super::{LoadState, OpenState, SFTP, modal_state, open_state_mut, resolve_server};

const READ_W: f32 = 720.0;
const MAX_PREVIEW_BYTES: usize = 5 * 1024 * 1024;
const PREVIEW_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0);
const PREVIEW_META: TextStyle = TextStyle::new(11.5, 400.0).lh(16.0);

pub(super) struct PreviewDoc {
    pub path: String,
    pub name: String,
    pub is_markdown: bool,
    pub show_source: bool,
    pub doc: CodeDocState,
    pub raw_text: String,
}

#[derive(Default)]
pub(super) enum PreviewState {
    #[default]
    Closed,
    Loading {
        path: String,
        name: String,
        generation: u64,
    },
    Ready(Box<PreviewDoc>),
    Error {
        path: String,
        name: String,
        message: String,
    },
}

impl PreviewState {
    pub fn is_open(&self) -> bool {
        !matches!(self, Self::Closed)
    }

    pub fn active_path(&self) -> Option<&str> {
        match self {
            Self::Closed => None,
            Self::Loading { path, .. } | Self::Error { path, .. } => Some(path),
            Self::Ready(doc) => Some(&doc.path),
        }
    }
}

pub(super) fn is_markdown_file(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    ext.eq_ignore_ascii_case("md")
        || ext.eq_ignore_ascii_case("markdown")
        || ext.eq_ignore_ascii_case("mdx")
}

/// Returns `false` for browser-rendered documents (HTML, SVG, PDF) and binary/media/archive files.
pub(super) fn is_previewable_file(name: &str) -> bool {
    if name.eq_ignore_ascii_case(".ds_store") || name.eq_ignore_ascii_case("thumbs.db") {
        return false;
    }
    let Some((_, ext)) = name.rsplit_once('.') else {
        return true;
    };
    let blocked = [
        // Browser-rendered / vector / page formats
        "html", "htm", "xhtml", "mhtml", "svg", "svgz", "pdf",
        // Images
        "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "avif", "tif", "tiff", "heic", "heif", "psd",
        // Audio / Video
        "mp4", "mov", "webm", "mkv", "avi", "m4v", "wmv", "mp3", "wav", "ogg", "flac", "m4a", "aac", "opus",
        // Archives / packages / disk images
        "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "dmg", "iso", "img", "deb", "rpm", "apk", "ipa",
        // Executables / compiled / bytecode / native libs
        "wasm", "exe", "dll", "so", "dylib", "bin", "o", "a", "obj", "lib", "class", "jar", "war", "pyc", "pyo",
        // Fonts
        "woff", "woff2", "ttf", "otf", "eot",
        // Office / databases
        "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "sqlite", "sqlite3", "db",
    ];
    !blocked.iter().any(|b| ext.eq_ignore_ascii_case(b))
}

pub(super) fn open_file_preview(s: &mut App, remote_path: String, name: String, tx: &mut Tx) {
    if !is_previewable_file(&name) {
        s.toast_fail(
            "Preview unavailable".to_owned(),
            "Preview is only available for code and Markdown files.".to_owned(),
        );
        tx.instant();
        return;
    }
    let Some((server_key, generation)) = open_state_mut(s).map(|st| {
        st.preview_generation = st.preview_generation.wrapping_add(1);
        let generation = st.preview_generation;
        st.preview = PreviewState::Loading {
            path: remote_path.clone(),
            name: name.clone(),
            generation,
        };
        (st.server.clone(), generation)
    }) else {
        return;
    };
    let Some((srv, _)) = resolve_server(s, &server_key) else {
        if let Some(st) = open_state_mut(s) {
            st.preview = PreviewState::Error {
                path: remote_path,
                name,
                message: "This server is not connected.".to_owned(),
            };
        }
        tx.instant();
        return;
    };
    tx.instant();
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("sftp-preview".to_owned()).spawn(move || {
            let res = opencode_kit::async_task::block_on_fast(rpc::download_file(&srv, &remote_path));
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let matches_gen = modal_state(s).is_some_and(|st| {
                    matches!(st.preview, PreviewState::Loading { generation: g, .. } if g == generation)
                });
                if !matches_gen {
                    return;
                }
                match res {
                    Ok((_, bytes)) => {
                        if bytes.len() > MAX_PREVIEW_BYTES {
                            if let Some(st) = open_state_mut(s) {
                                st.preview = PreviewState::Error {
                                    path: remote_path,
                                    name,
                                    message: "This file is too large to preview (limit is 5 MB).".to_owned(),
                                };
                            }
                            tx.instant();
                            return;
                        }
                        if bytes.contains(&0) {
                            if let Some(st) = open_state_mut(s) {
                                st.preview = PreviewState::Closed;
                            }
                            s.toast_fail(
                                "Preview unavailable".to_owned(),
                                "Preview is only available for code and Markdown files.".to_owned(),
                            );
                            tx.instant();
                            return;
                        }
                        let Ok(text) = String::from_utf8(bytes) else {
                            if let Some(st) = open_state_mut(s) {
                                st.preview = PreviewState::Closed;
                            }
                            s.toast_fail(
                                "Preview unavailable".to_owned(),
                                "Preview is only available for code and Markdown files.".to_owned(),
                            );
                            tx.instant();
                            return;
                        };
                        let is_md = is_markdown_file(&name);
                        let doc = CodeDocState::new(&remote_path, &text);
                        if let Some(st) = open_state_mut(s) {
                            st.preview = PreviewState::Ready(Box::new(PreviewDoc {
                                path: remote_path,
                                name,
                                is_markdown: is_md,
                                show_source: false,
                                doc,
                                raw_text: text,
                            }));
                        }
                    }
                    Err(RpcError::PluginMissing) => {
                        if let Some(st) = open_state_mut(s) {
                            st.preview = PreviewState::Closed;
                            st.load = LoadState::PluginMissing;
                        }
                    }
                    Err(RpcError::Message(message)) => {
                        if let Some(st) = open_state_mut(s) {
                            st.preview = PreviewState::Error { path: remote_path, name, message };
                        }
                    }
                }
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (srv, deliver);
    }
}

pub(super) fn close_preview(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s) {
        st.preview = PreviewState::Closed;
    }
    tx.instant();
}

fn toggle_markdown_source(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s)
        && let PreviewState::Ready(doc) = &mut st.preview
    {
        doc.show_source = !doc.show_source;
    }
    tx.instant();
}

fn toggle_code_wrap(s: &mut App, tx: &mut Tx) {
    if let Some(st) = open_state_mut(s)
        && let PreviewState::Ready(doc) = &mut st.preview
    {
        let next = !doc.doc.wrap();
        doc.doc.set_wrap(next);
    }
    tx.instant();
}

fn preview_doc_ref(s: &App) -> &CodeDocState {
    let slot = s.kernel.slots.get(&SFTP);
    if let super::ModalState::Open(open) = &slot.modal
        && let PreviewState::Ready(doc) = &open.preview
    {
        return &doc.doc;
    }
    &slot.empty_doc
}

fn preview_doc_mut(s: &mut App) -> &mut CodeDocState {
    let slot = s.kernel.slots.get_mut(&SFTP);
    if let super::ModalState::Open(open) = &mut slot.modal
        && let PreviewState::Ready(doc) = &mut open.preview
    {
        return &mut doc.doc;
    }
    &mut slot.empty_doc
}

fn render_markdown_body(src: &str, p: &Pal) -> El {
    let k = &kit(p);
    let dialect = rune_kit::markdown::Dialect::new().autolink_code(true);
    let style = markdown_style(p, p.text, READ_W)
        .selection(p.selection)
        .table_fade(0.0);
    let rendered = Markdown::borrowed()
        .dialect(dialect)
        .missing_image(rune_kit::markdown::MissingImage::AltText)
        .style(style)
        .wrap_anywhere(true)
        .build_str(k, src);

    let inner = col()
        .w_full()
        .items_center()
        .px(24.0)
        .py(20.0)
        .child(col().w_full().max_w(READ_W).child(rendered));

    scroller("sftp-preview-md-scroll").hidden(
        col().w_full().grow(1.0).shrink().min_h(0.0).fill(p.bg_base),
        inner,
    )
}

pub(super) fn render_preview(s: &App, st: &OpenState, p: &Pal) -> Option<El> {
    if !st.preview.is_open() {
        return None;
    }
    let k = &kit(p);
    let (name, path) = match &st.preview {
        PreviewState::Closed => return None,
        PreviewState::Loading { name, path, .. } | PreviewState::Error { name, path, .. } => {
            (name.as_str(), path.as_str())
        }
        PreviewState::Ready(doc) => (doc.name.as_str(), doc.path.as_str()),
    };

    let copy_target = path.to_owned();
    let dl_path = path.to_owned();
    let dl_name = name.to_owned();

    let mut header = row()
        .key("sftp-preview-header")
        .w_full()
        .px(14.0)
        .py(8.0)
        .gap(6.0)
        .center_y()
        .fill(p.layer1)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(1.0)
                .child(text(name.to_owned()).font(PREVIEW_TITLE).color(p.text).truncate())
                .child(text(path.to_owned()).font(PREVIEW_META).color(p.muted).truncate()),
        );

    if let PreviewState::Ready(doc) = &st.preview {
        if doc.is_markdown {
            let toggle_label = if doc.show_source { "Preview" } else { "Source" };
            header = header.child(
                widgets::button(toggle_label, ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut Tx| toggle_markdown_source(s, tx))
                    .build(k)
                    .key("sftp-preview-md-toggle"),
            );
        }
        if !doc.is_markdown || doc.show_source {
            let wrap_label = if doc.doc.wrap() { "No wrap" } else { "Wrap" };
            header = header.child(
                widgets::button(wrap_label, ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut Tx| toggle_code_wrap(s, tx))
                    .build(k)
                    .key("sftp-preview-wrap-toggle"),
            );
        }
    }

    header = header
        .child(
            widgets::button("Copy path", ButtonVariant::Ghost)
                .icon(&ic::COPY)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App, tx: &mut Tx| copy_path(s, copy_target.clone(), tx))
                .build(k)
                .key("sftp-preview-copy-path"),
        )
        .child(
            widgets::button("Download", ButtonVariant::Neutral)
                .icon(&ic::DOWNLOAD)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App, tx: &mut Tx| {
                    start_download(s, dl_path.clone(), dl_name.clone(), tx);
                })
                .build(k)
                .key("sftp-preview-download"),
        )
        .child(
            widgets::button("Close", ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App, tx: &mut Tx| close_preview(s, tx))
                .build(k)
                .key("sftp-preview-close"),
        );

    let body = match &st.preview {
        PreviewState::Closed => el(),
        PreviewState::Loading { .. } => col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .fill(p.bg_base)
            .center()
            .child(text("Loading file…").font(widgets::BODY).color(p.muted)),
        PreviewState::Error { message, .. } => col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .fill(p.bg_base)
            .center()
            .px(24.0)
            .gap(8.0)
            .child(text(message.clone()).font(widgets::BODY).color(p.danger).wrap().w_full())
            .child(spacer().h(1.0)),
        PreviewState::Ready(doc) => {
            if doc.is_markdown && !doc.show_source {
                render_markdown_body(&doc.raw_text, p)
            } else {
                CodeViewer::new(
                    format!("sftp-preview-code-{}", doc.path),
                    preview_doc_ref,
                    preview_doc_mut,
                )
                .build(s, p)
            }
        }
    };

    Some(
        col()
            .key("sftp-preview-pane")
            .grow(1.35)
            .shrink()
            .min_w(0.0)
            .h_full()
            .fill(p.bg_base)
            .child(header)
            .child(rule(1.0, p.border_muted))
            .child(body),
    )
}
