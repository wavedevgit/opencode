//! One session row design per combination of the sidebar's Show on row options (Time, Project,
//! Server), as picked from the sidebar row permutations review.

use opencode_feature_settings::new_navigation::NavigationSettings;
use opencode_i18n::t;
use opencode_ui::metrics_cache::StampCache;
use opencode_ui::palette::Pal;
use rune::{Color, El, TextStyle, row, text};

use super::items::SUB_META;
use crate::view::sidebar::section_head::fade;
use crate::icons::{Agent, harness_label};
use rune_kit::shell::TabItemStatus;

/// The gap between a two-line row's lines: 3 pt more than the review's mocks, so the lines read apart.
pub(crate) const LINE_GAP: f32 = 3.0;
/// The room above a card's title and below its last line.
pub(crate) const PAD_Y: f32 = 9.0;
pub(crate) const TWO_LINE_H: f32 = PAD_Y + 16.0 + LINE_GAP + 16.0 + PAD_Y;
/// A 28 pt lane centred on the card's title, which what is pinned to its first line is centred in.
pub(crate) const TITLE_LANE_H: f32 = PAD_Y + 16.0 + PAD_Y;
/// The harness's name.
const HARNESS: TextStyle = TextStyle::new(11.5, 520.0).lh(16.0);
const TIME: TextStyle = SUB_META.features("'tnum' 1");
/// About 44% of a row's second line at the sidebar's usual width, so a host keeps its name beside a long project.
const HOST_MAX: f32 = 112.0;

/// What the Show on row menu turns on. Server counts only while more than one server is connected.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Shown {
    pub(crate) time: bool,
    pub(crate) project: bool,
    pub(crate) server: bool,
}

impl Shown {
    pub(crate) fn of(nav: &NavigationSettings, servers: usize) -> Self {
        Self { time: nav.show_time, project: nav.show_project, server: nav.show_server && servers > 1 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Design {
    /// A draft: its pencil and title, on one line.
    Draft,
    /// Project tile, title, status; the harness below, as in every design from here on.
    Plain,
    /// Project tile, title, status; the age at the second line's end.
    Time,
    /// Title, status; the project below.
    Project,
    /// Project tile, title, status; the server below.
    Server,
    /// Title, status; the project below, the age at its end.
    TimeProject,
    /// Project tile, title, status; the server below, the age at its end.
    TimeServer,
    /// Title, status; "server / project" below.
    ProjectServer,
    /// Title, status; "server / project" below, the age at its end.
    All,
}

impl Design {
    /// A section headed by a project or a server leaves that item off its rows.
    pub(crate) fn of(shown: Shown, under_project: bool, under_server: bool) -> Self {
        match (shown.time, shown.project && !under_project, shown.server && !under_server) {
            (false, false, false) => Self::Plain,
            (true, false, false) => Self::Time,
            (false, true, false) => Self::Project,
            (false, false, true) => Self::Server,
            (true, true, false) => Self::TimeProject,
            (true, false, true) => Self::TimeServer,
            (false, true, true) => Self::ProjectServer,
            (true, true, true) => Self::All,
        }
    }

    /// A session's card has its harness on a second line, with whatever Show on row adds, so the
    /// title's line keeps only the status.
    pub(crate) fn two_line(self) -> bool {
        self != Self::Draft
    }

    pub(crate) fn height(self) -> f32 {
        if self.two_line() { TWO_LINE_H } else { 28.0 }
    }

    /// Whether the project's 16 pt tile leads the row: whenever its name isn't shown.
    pub(crate) fn tile(self) -> bool {
        !self.shows_project()
    }

    pub(crate) fn shows_time(self) -> bool {
        matches!(self, Self::Time | Self::TimeProject | Self::TimeServer | Self::All)
    }

    pub(crate) fn shows_project(self) -> bool {
        matches!(self, Self::Project | Self::TimeProject | Self::ProjectServer | Self::All)
    }

    pub(crate) fn shows_server(self) -> bool {
        matches!(self, Self::Server | Self::TimeServer | Self::ProjectServer | Self::All)
    }

    pub(super) fn line_gap(self) -> f32 {
        LINE_GAP
    }

    pub(super) fn pad_bottom(self) -> f32 {
        PAD_Y
    }

    pub(super) fn gap(self) -> f32 {
        8.0
    }

    /// The card's second line: its harness, then "server / project" (or whichever is shown), with
    /// the age at the line's end beside them.
    pub(crate) fn second_line(self, p: &Pal, project: &str, server: Option<&str>, age: Option<&str>, harness: Option<Agent>, meta: Color) -> Option<El> {
        if !self.two_line() {
            return None;
        }
        let server = server.filter(|_| self.shows_server());
        let project = self.shows_project().then_some(project);
        let age = age.filter(|_| self.shows_time()).map(|a| text(a).key("time").font(TIME).color(meta));
        let has_place = server.is_some() || project.is_some();
        let place = row()
            .key("where")
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(5.0)
            .center_y()
            .children((harness.is_some() && has_place).then(|| text("\u{b7}").font(SUB_META).color(p.icon_faint)))
            .children(server.map(|name| {
                let name = meta_text(name, meta);
                if project.is_some() { name.max_w(HOST_MAX) } else { name }
            }))
            .children((server.is_some() && project.is_some()).then(|| text("/").font(SUB_META).color(p.icon_faint)))
            .children(project.map(|name| meta_text(name, meta)));
        let line = row().key("line2").w_full().h(16.0).gap(5.0).center_y();
        Some(line.children(harness.map(|h| harness_label(p, h, HARNESS))).child(place).children(age))
    }
}

/// What a row's status says beside its mark. An idle row says nothing.
pub(crate) fn status_word(p: &Pal, status: TabItemStatus) -> Option<(&'static str, Color)> {
    Some(match status {
        TabItemStatus::Busy => (t!("sidebar.inbox.status.working"), p.muted),
        TabItemStatus::Attention => (t!("navigation.section.attention"), p.warning),
        TabItemStatus::Unread => (t!("sidebar.inbox.status.done"), p.text),
        TabItemStatus::Failed => (t!("navigation.status.failed"), p.danger),
        TabItemStatus::Saved => return None,
    })
}

/// A [`status_word`], as wide as [`word_width`] measures it. The row's own label says it too.
pub(crate) fn status_word_el((word, color): (&'static str, Color)) -> El {
    row().key("status-word").w(word_width(word)).h(16.0).center_y().a11y_hidden().child(text(word).font(TIME).color(color))
}

const AGE_WIDTH_CACHE_CAP: usize = 64;
const AGE_WIDTH_MAX_BYTES: usize = 32;

thread_local! {
    static AGE_W: StampCache<Box<str>, f32, AGE_WIDTH_CACHE_CAP> = const { StampCache::new() };
}

/// Releases the sidebar age-width cache and its backing map allocation.
pub(crate) fn clear_age_width_cache() { AGE_W.try_with(StampCache::clear).ok(); }

/// Approximate heap bytes retained by the sidebar age-width measurement cache.
#[cfg(feature = "perf-monitor")]
pub(crate) fn age_width_cache_bytes() -> usize {
    AGE_W.try_with(|cache| cache.estimated_bytes(|age| age.len())).unwrap_or(0)
}

fn measure_age_width(age: &str) -> f32 { rune::text::measure(age, &[], TIME, None).0.ceil() }

/// The width of a status's word.
pub(crate) fn word_width(age: &str) -> f32 {
    if age.len() > AGE_WIDTH_MAX_BYTES {
        return measure_age_width(age);
    }
    AGE_W
        .try_with(|cache| {
            cache.get_or_measure_with(
                age,
                |cached, query: &&str| &**cached == *query,
                Box::from,
                clear_age_width_cache,
                || { let w = measure_age_width(age); Some((w, !w.is_nan())) },
            )
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| measure_age_width(age))
}

fn meta_text(s: &str, color: Color) -> El {
    fade(text(s).font(SUB_META).color(color).shrink().min_w(0.0), SUB_META).dir(rune::Direction::Auto)
}
