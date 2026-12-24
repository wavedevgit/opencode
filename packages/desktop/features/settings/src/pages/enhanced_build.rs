//! Settings › Enhancements: this app's own commit, and whether the fork has a newer one.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::PopupHost;
use opencode_ui::widgets;
use rune::{El, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize};

use super::{BODY, LINE, NAME};
use crate::host::SettingsHost;

/// What the last look at the fork's GitHub found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum BuildCheck {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Behind {
        commits: u64,
        url: String,
    },
    /// The build's commit is not on GitHub.
    Unpublished,
    Failed(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EnhancedBuild {
    /// `None` for a local build, which does not track its commit.
    pub commit: Option<&'static str>,
    pub check: BuildCheck,
}

pub(super) fn card<H: SettingsHost + PopupHost + 'static>(build: &EnhancedBuild, p: &Pal) -> El {
    let k = &kit(p);
    let version = build.commit.map_or_else(
        || "Local build, without a commit".to_owned(),
        |commit| format!("Commit {}", commit.get(..10).unwrap_or(commit)),
    );
    let (badge, badge_color) = match &build.check {
        BuildCheck::Idle | BuildCheck::Unpublished | BuildCheck::Failed(_) => (None, p.muted),
        BuildCheck::Checking => (Some("Checking…"), p.muted),
        BuildCheck::UpToDate => (Some("Up to date"), p.success),
        BuildCheck::Behind { .. } => (Some("Update available"), p.v1_icon_warning),
    };
    let detail = match &build.check {
        BuildCheck::Behind { commits, .. } => {
            let count = if *commits == 1 { "1 new commit is".to_owned() } else { format!("{commits} new commits are") };
            Some(format!(
                "{count} on your fork's dev branch. To update, run git pull and then bash install-enhanced.sh --from-github in your opencode folder."
            ))
        }
        BuildCheck::Unpublished => Some("This build's commit is not on GitHub, so it can't be compared.".to_owned()),
        BuildCheck::Failed(error) => Some(error.clone()),
        BuildCheck::Idle | BuildCheck::Checking | BuildCheck::UpToDate => None,
    };
    let check = build.commit.map(|_| {
        widgets::button("Check for updates", ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .disabled(matches!(build.check, BuildCheck::Checking))
            .on_press(|s: &mut H, tx: &mut Tx| {
                s.check_enhanced_build();
                tx.instant();
            })
            .build(k)
            .key("settings-enhanced-check")
    });
    let changes = match &build.check {
        BuildCheck::Behind { url, .. } => {
            let url = url.clone();
            Some(
                widgets::button("View changes", ButtonVariant::Ghost)
                    .control_size(ControlSize::Regular)
                    .on_press(move |s: &mut H, tx: &mut Tx| s.open_external(&url, tx))
                    .build(k)
                    .key("settings-enhanced-changes"),
            )
        }
        _ => None,
    };
    col()
        .key("settings-enhanced-build")
        .w_full()
        .radius(8.0)
        .fill(p.layer1)
        .box_shadow(Pal::ring_in(p.border_muted))
        .padding(16.0)
        .gap(12.0)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(
                    col()
                        .shrink()
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text("OpenCode Enhanced").font(NAME).color(p.text))
                        .child(text(version).font(LINE).color(p.muted).truncate()),
                )
                .child(spacer())
                .children(badge.map(|label| {
                    row().px(8.0).py(2.0).radius(999.0).fill(p.layer2).child(text(label).font(LINE).color(badge_color))
                })),
        )
        .children(detail.map(|copy| text(copy).font(BODY).color(p.muted).wrap().w_full()))
        .children(check.map(|check| row().gap(8.0).child(check).children(changes)))
}
