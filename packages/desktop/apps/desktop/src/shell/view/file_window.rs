//! Dedicated popped-out file-only window (`Kind::File`): renders a Chrome-style custom titlebar
//! with filename, path subtitle, Copy path / Markdown / Wrap controls, and a full-bleed file
//! viewer (`opencode_code_view::CodeViewer` + `rune_kit::Markdown`) with zero sidebar, zero chat
//! timeline, and zero composer.

use opencode_code_view::{CodeDocState, CodeViewer};
use opencode_kernel::{AppFeedback as _, Slot};
use opencode_ui::palette::{Elevate as _, Pal, kit, pal};
use opencode_ui::scroller::scroller;
use opencode_ui::style::markdown_style;
use opencode_ui::widgets;
use rune::{Cx, Drag, El, Phase, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Markdown};
use rune_theme_opencode::icons as ic;

use super::{chrome, titlebar_height};
use crate::App;
use crate::windows::detached_file::FileWindowTarget;

const MAC_TITLEBAR_H: f32 = 42.0;
const READ_W: f32 = 760.0;
const MAX_FILE_BYTES: usize = 5 * 1024 * 1024;
const TITLE_STYLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const PATH_STYLE: TextStyle = TextStyle::new(11.5, 400.0).lh(15.0);

pub(crate) static FILE_WINDOW: Slot<DetachedFileState> = Slot::new();

pub(crate) struct FileDoc {
    pub path: String,
    pub name: String,
    pub directory: String,
    pub is_markdown: bool,
    pub show_source: bool,
    pub doc: CodeDocState,
    pub raw_text: String,
}

#[derive(Default)]
pub(crate) enum LoadState {
    #[default]
    Empty,
    Loading {
        path: String,
        name: String,
        directory: String,
    },
    Ready(Box<FileDoc>),
    Error {
        path: String,
        name: String,
        directory: String,
        message: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) enum FileTabDrag {
    #[default]
    Idle,
    Pressed,
    Dragging {
        at: [f32; 2],
        outside: bool,
    },
}

#[derive(Default)]
pub(crate) struct DetachedFileState {
    pub load: LoadState,
    pub empty_doc: CodeDocState,
    pub tab_drag: FileTabDrag,
}

impl DetachedFileState {
    fn header_info(&self) -> (&str, &str, &str) {
        match &self.load {
            LoadState::Empty => ("File", "", ""),
            LoadState::Loading { name, path, directory }
            | LoadState::Error { name, path, directory, .. } => (name, path, directory),
            LoadState::Ready(doc) => (&doc.name, &doc.path, &doc.directory),
        }
    }
}

fn is_markdown_file(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    ext.eq_ignore_ascii_case("md")
        || ext.eq_ignore_ascii_case("markdown")
        || ext.eq_ignore_ascii_case("mdx")
}

/// OS window title for a detached file window.
pub(crate) fn window_title(s: &App) -> String {
    let st = s.kernel.slots.get(&FILE_WINDOW);
    let (name, _, _) = st.header_info();
    [name, " \u{00b7} OpenCode Enhanced"].concat()
}

impl App {
    /// Initializes a freshly opened `Kind::File` window from `target`, rendering cached content
    /// immediately or loading from disk / server on a background thread.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn init_file_window(&mut self, target: FileWindowTarget) {
        let is_md = is_markdown_file(&target.name);
        if let Some(raw_text) = target.initial_text {
            let doc = CodeDocState::new(&target.path, &raw_text);
            self.kernel.slots.get_mut(&FILE_WINDOW).load = LoadState::Ready(Box::new(FileDoc {
                path: target.path,
                name: target.name,
                directory: target.directory,
                is_markdown: is_md,
                show_source: false,
                doc,
                raw_text,
            }));
            return;
        }
        let path = target.path.clone();
        let name = target.name.clone();
        let directory = target.directory.clone();
        self.kernel.slots.get_mut(&FILE_WINDOW).load = LoadState::Loading {
            path: path.clone(),
            name: name.clone(),
            directory: directory.clone(),
        };
        let deliver = self.deliverer();
        let full_path = resolve_disk_path(&directory, &path);
        let remote_srv = crate::servers::registry::visible(self)
            .into_iter()
            .find(|e| crate::servers::runtime::same_peer_key(&e.key(), &target.server))
            .filter(|e| !e.conn.is_local_builtin())
            .and_then(|e| crate::servers::registry::server_for(&e.conn));
        let path_for_fetch = path.clone();
        let dir_for_fetch = directory.clone();
        let _ = std::thread::Builder::new().name("detached-file-load".into()).spawn(move || {
            let result = if let Some(srv) = remote_srv {
                load_remote_file(&srv, &dir_for_fetch, &path_for_fetch)
            } else {
                load_local_file(&full_path)
            };
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                let st = s.kernel.slots.get_mut(&FILE_WINDOW);
                st.load = match result {
                    Ok(raw_text) => {
                        let doc = CodeDocState::new(&path, &raw_text);
                        LoadState::Ready(Box::new(FileDoc {
                            path,
                            name,
                            directory,
                            is_markdown: is_md,
                            show_source: false,
                            doc,
                            raw_text,
                        }))
                    }
                    Err(message) => LoadState::Error { path, name, directory, message },
                };
                tx.instant();
            }));
        });
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn resolve_disk_path(directory: &str, path: &str) -> std::path::PathBuf {
    let p = std::path::Path::new(path);
    if p.is_absolute() || directory.is_empty() {
        p.to_path_buf()
    } else {
        std::path::Path::new(directory).join(p)
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn load_remote_file(srv: &opencode_kit::client::Server, directory: &str, path: &str) -> Result<String, String> {
    let encoded: String = path.split('/').map(encode_path_segment).collect::<Vec<_>>().join("/");
    let q = opencode_kit::integration::location_query((!directory.is_empty()).then_some(directory));
    let route = format!("/api/fs/read/{encoded}{q}");
    let bytes = opencode_kit::async_task::block_on_fast(srv.get_bytes(&route))
        .map_err(|e| format!("Could not read remote file: {e}"))?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err("This file is too large to display (limit is 5 MB).".to_owned());
    }
    if bytes.contains(&0) {
        return Err("Binary files cannot be displayed in the text viewer.".to_owned());
    }
    String::from_utf8(bytes).map_err(|_| "This file is not valid UTF-8 text.".to_owned())
}

#[cfg(not(target_arch = "wasm32"))]
fn load_local_file(path: &std::path::Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Could not read file: {e}"))?;
    if meta.len() as usize > MAX_FILE_BYTES {
        return Err("This file is too large to display (limit is 5 MB).".to_owned());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read file: {e}"))?;
    if bytes.contains(&0) {
        return Err("Binary files cannot be displayed in the text viewer.".to_owned());
    }
    String::from_utf8(bytes).map_err(|_| "This file is not valid UTF-8 text.".to_owned())
}

fn doc_ref(s: &App) -> &CodeDocState {
    let st = s.kernel.slots.get(&FILE_WINDOW);
    if let LoadState::Ready(doc) = &st.load {
        return &doc.doc;
    }
    &st.empty_doc
}

fn doc_mut(s: &mut App) -> &mut CodeDocState {
    let st = s.kernel.slots.get_mut(&FILE_WINDOW);
    if let LoadState::Ready(doc) = &mut st.load {
        return &mut doc.doc;
    }
    &mut st.empty_doc
}

fn toggle_markdown_source(s: &mut App, tx: &mut Tx) {
    if let LoadState::Ready(doc) = &mut s.kernel.slots.get_mut(&FILE_WINDOW).load {
        doc.show_source = !doc.show_source;
    }
    tx.instant();
}

fn toggle_code_wrap(s: &mut App, tx: &mut Tx) {
    if let LoadState::Ready(doc) = &mut s.kernel.slots.get_mut(&FILE_WINDOW).load {
        let next = !doc.doc.wrap();
        doc.doc.set_wrap(next);
    }
    tx.instant();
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
        .px(28.0)
        .py(24.0)
        .child(col().w_full().max_w(READ_W).child(rendered));

    scroller("file-window-md-scroll").hidden(
        col().w_full().grow(1.0).shrink().min_h(0.0).fill(p.bg_base),
        inner,
    )
}

fn on_file_tab_drag(s: &mut App, rel_path: &str, d: &Drag, tx: &mut Tx) {
    if tx.button() != rune::PointerButton::Primary {
        return;
    }
    let zoom = s.effective_zoom().max(0.25);
    let st = s.kernel.slots.get_mut(&FILE_WINDOW);
    match d.phase {
        Phase::Down => {
            st.tab_drag = FileTabDrag::Pressed;
            tx.live_only();
        }
        Phase::Move => {
            if !matches!(st.tab_drag, FileTabDrag::Pressed | FileTabDrag::Dragging { .. }) {
                tx.live_only();
                return;
            }
            if d.dx.hypot(d.dy) < 4.0 {
                tx.live_only();
                return;
            }
            let raw = d.window_point();
            let at = [raw[0] / zoom, raw[1] / zoom];
            let outside = if let Some(r) = rune::memo::layout("window-column") {
                at[0] < r[0] || at[1] < r[1] || at[0] > r[0] + r[2] || at[1] > r[1] + r[3]
            } else {
                at[0] < 0.0 || at[1] < 0.0
            };
            st.tab_drag = FileTabDrag::Dragging { at, outside };
            tx.instant();
        }
        Phase::Up => {
            let prev = std::mem::take(&mut st.tab_drag);
            if !d.cancelled()
                && matches!(prev, FileTabDrag::Dragging { outside: true, .. })
                && !rel_path.is_empty()
            {
                crate::windows::detached_file::dock_file_back(s, rel_path, d.screen_point(), tx);
                return;
            }
            tx.instant();
        }
    }
}

fn file_drag_preview_card(st: &DetachedFileState, name: &str, outside: bool, p: &Pal) -> El {
    let accent = p.v2.icon_accent;
    let lines: Vec<String> = match &st.load {
        LoadState::Ready(doc) => doc
            .raw_text
            .lines()
            .take(4)
            .map(|l| l.chars().take(34).collect())
            .collect(),
        _ => Vec::new(),
    };
    let tab_pill = row()
        .h(22.0)
        .max_w(160.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .radius(6.0)
        .fill(p.bg_base)
        .border(1.0, p.border_muted)
        .child(icon(&ic::FILE_DOCUMENT, 11.0).color(accent))
        .child(
            text(name.to_owned())
                .font(TextStyle::new(11.5, 530.0).lh(14.0))
                .color(p.text)
                .shrink()
                .min_w(0.0)
                .truncate(),
        );
    let dots = row()
        .gap(4.0)
        .center_y()
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted))
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted))
        .child(el().size(6.0, 6.0).radius(3.0).fill(p.border_muted));
    let mini_bar = row()
        .w_full()
        .h(30.0)
        .px(7.0)
        .gap(6.0)
        .center_y()
        .fill(p.bg_deep)
        .child(tab_pill)
        .child(spacer())
        .child(dots);
    let mut body = col()
        .w_full()
        .grow(1.0)
        .px(10.0)
        .py(8.0)
        .gap(3.0)
        .fill(p.bg_base);
    if lines.is_empty() {
        body = body
            .child(el().w(148.0).h(5.0).radius(2.5).fill(p.hover))
            .child(el().w(190.0).h(5.0).radius(2.5).fill(p.hover.alpha(0.75)))
            .child(el().w(122.0).h(5.0).radius(2.5).fill(p.hover.alpha(0.55)));
    } else {
        for line in lines {
            body = body.child(
                text(if line.is_empty() { " ".to_owned() } else { line })
                    .font(TextStyle::new(10.0, 400.0).lh(13.0))
                    .color(p.muted)
                    .truncate(),
            );
        }
    }
    body = body.child(spacer()).child(
        row()
            .h(20.0)
            .px(7.0)
            .center_y()
            .radius(5.0)
            .fill(accent.alpha(0.14))
            .border(1.0, accent.alpha(0.4))
            .child(
                text(if outside { "Release to dock in window" } else { "Drag out to other window" })
                    .font(TextStyle::new(10.5, 550.0).lh(13.0))
                    .color(accent),
            ),
    );
    col()
        .key("file-tab-drag-ghost")
        .w(240.0)
        .h(142.0)
        .radius(10.0)
        .fill(p.bg_deep)
        .border(1.5, accent.alpha(0.85))
        .elevate(p.raised)
        .opacity(0.96)
        .clip_soft(0.0)
        .child(mini_bar)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .px(4.0)
                .pb(4.0)
                .child(col().w_full().grow(1.0).radius(7.0).clip_soft(0.0).child(body)),
        )
}

/// Dedicated file-only window shell: Chrome-style titlebar with a draggable file tab + full-bleed
/// file viewer only.
pub(super) fn shell(s: &App, cx: &mut Cx<App>) -> El {
    let p = &pal(s.dark(cx));
    let k = &kit(p);
    cx.time_scale(crate::knobs::time_scale(s));
    cx.reduced_motion(s.effective_reduced_motion(cx.system_reduced_motion()));
    let zoom = s.effective_zoom_for(cx.system_text_scale()).clamp(0.25, 4.0);
    let mac = cfg!(target_os = "macos");
    let custom_controls = super::window_controls::shown(cx);
    let bar_h = if mac {
        MAC_TITLEBAR_H / zoom
    } else {
        titlebar_height(zoom) / zoom
    };

    let st = s.kernel.slots.get(&FILE_WINDOW);
    let (name, path, _) = st.header_info();
    let copy_path_str = path.to_owned();

    let mut actions = row().key("file-window-actions").gap(4.0).center_y().no_window_drag();
    if let LoadState::Ready(doc) = &st.load {
        if doc.is_markdown {
            let toggle_label = if doc.show_source { "Preview" } else { "Source" };
            actions = actions.child(
                widgets::button(toggle_label, ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut Tx| toggle_markdown_source(s, tx))
                    .build(k)
                    .key("file-window-md-toggle"),
            );
        }
        if !doc.is_markdown || doc.show_source {
            let wrap_label = if doc.doc.wrap() { "No wrap" } else { "Wrap" };
            actions = actions.child(
                widgets::button(wrap_label, ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut Tx| toggle_code_wrap(s, tx))
                    .build(k)
                    .key("file-window-wrap-toggle"),
            );
        }
    }
    if !copy_path_str.is_empty() {
        actions = actions.child(
            widgets::button("Copy path", ButtonVariant::Ghost)
                .icon(&ic::COPY)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App, tx: &mut Tx| {
                    tx.copy(copy_path_str.clone());
                    s.toast_succeed("Path copied".to_owned(), copy_path_str.clone());
                    tx.instant();
                })
                .build(k)
                .key("file-window-copy-path"),
        );
    }
    if custom_controls {
        actions = actions.child(super::window_controls::buttons(p, cx.is_maximized()));
    }

    let drag_path = path.to_owned();
    let dragging_tab = matches!(st.tab_drag, FileTabDrag::Dragging { .. });
    let tab_close = el()
        .key("file-window-tab-close")
        .role("button")
        .label("Close file window")
        .size(18.0, 18.0)
        .radius(4.0)
        .center()
        .hover(p.hover)
        .on_press(|_: &mut App, tx: &mut Tx| tx.close_window())
        .child(icon(&ic::CLOSE_SMALL, 11.0).color(p.icon_muted));

    let file_tab = row()
        .key("file-window-tab")
        .h(28.0)
        .max_w(260.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .fill(p.bg_base)
        .border(1.0, p.border_muted)
        .opacity(if dragging_tab { 0.45 } else { 1.0 })
        .no_window_drag()
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            on_file_tab_drag(s, &drag_path, d, tx);
        })
        .child(icon(&ic::FILE_DOCUMENT, 13.0).color(p.icon_muted))
        .child(text(name.to_owned()).font(TITLE_STYLE).color(p.text).shrink().min_w(0.0).truncate())
        .child(tab_close);

    let title_block = row()
        .key("file-window-title")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(10.0)
        .center_y()
        .child(file_tab)
        .children(
            (!path.is_empty() && path != name).then(|| {
                text(path.to_owned())
                    .font(PATH_STYLE)
                    .color(p.muted)
                    .shrink()
                    .min_w(0.0)
                    .truncate()
            }),
        );

    let pad_l = if mac {
        (chrome().lights_end + 14.0).max(84.0)
    } else {
        14.0
    };
    let pad_r = if custom_controls {
        8.0
    } else {
        chrome().caption_w.max(10.0)
    };

    let titlebar = row()
        .key("file-window-titlebar")
        .role("banner")
        .w_full()
        .h(bar_h)
        .pl(pad_l)
        .pr(pad_r)
        .gap(10.0)
        .center_y()
        .fill(p.bg_deep)
        .window_drag()
        .child(title_block)
        .child(actions);

    let body = match &st.load {
        LoadState::Empty => el(),
        LoadState::Loading { .. } => col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .fill(p.bg_base)
            .center()
            .child(text("Loading file…").font(widgets::BODY).color(p.muted)),
        LoadState::Error { message, .. } => col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .fill(p.bg_base)
            .center()
            .px(24.0)
            .gap(8.0)
            .child(text(message.clone()).font(widgets::BODY).color(p.danger).wrap().w_full())
            .child(spacer().h(1.0)),
        LoadState::Ready(doc) => {
            if doc.is_markdown && !doc.show_source {
                render_markdown_body(&doc.raw_text, p)
            } else {
                CodeViewer::new(format!("file-window-code-{}", doc.path), doc_ref, doc_mut).build(s, p)
            }
        }
    };

    let panel = col()
        .key("panel")
        .role("main")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .radius(10.0)
        .fill(p.bg_base)
        .elevate(p.raised)
        .clip_soft(0.0)
        .child(body);

    let main_wrap = col()
        .key("window-main")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .pl(8.0)
        .pr(8.0)
        .pb(8.0)
        .child(panel);

    let ghost = match &st.tab_drag {
        FileTabDrag::Dragging { at, outside } => {
            let x = (at[0] - 44.0).max(8.0);
            let y = (at[1] + 10.0).max(8.0);
            Some(
                el()
                    .key("file-tab-drag-layer")
                    .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                    .inert()
                    .child(
                        file_drag_preview_card(st, name, *outside, p)
                            .absolute(x, y)
                            .unmirrored()
                            .paint_contained_self(),
                    ),
            )
        }
        _ => None,
    };
    let window = col()
        .key("window-column")
        .w_full()
        .h_full()
        .child(titlebar)
        .child(main_wrap)
        .children(ghost);
    if p.bg_deep.a < 1.0 { window.fill(p.bg_deep) } else { window }
}
