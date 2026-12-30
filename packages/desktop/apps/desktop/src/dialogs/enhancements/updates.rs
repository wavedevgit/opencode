//! Whether newer versions exist: of this app on the fork's GitHub, and of the server plugins it installs.

use std::collections::BTreeMap;

use opencode_feature_settings::pages::enhanced_build::{BuildCheck, EnhancedBuild};
use opencode_kernel::{KernelBuilder, Slot};
#[cfg(not(target_arch = "wasm32"))]
use opencode_kit::client::Server;
use opencode_kit::plugin_install::{self, Stamp};
#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};

use crate::App;
#[cfg(not(target_arch = "wasm32"))]
use crate::status_toast::{self, DesktopToastAction, Entry, ToastAction};

/// Installed plugins by file name; `None` for one installed before plugins carried a commit.
pub type Versions = BTreeMap<String, Option<Stamp>>;

#[derive(Default)]
struct UpdatesSlot {
    check: BuildCheck,
    started: bool,
    revision: u64,
}

static UPDATES: Slot<UpdatesSlot> = Slot::new();

pub fn init() {
    plugin_install::set_bundled(option_env!("OPENCODE_ENHANCED_PLUGIN_COMMITS").unwrap_or_default());
}

pub fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&UPDATES);
}

pub fn build(s: &App) -> EnhancedBuild {
    EnhancedBuild { commit: crate::updater::build_commit(), check: s.kernel.slots.get(&UPDATES).check.clone() }
}

pub fn revision(s: &App) -> u64 {
    s.kernel.slots.get(&UPDATES).revision
}

fn set(s: &mut App, check: BuildCheck) {
    let slot = s.kernel.slots.get_mut(&UPDATES);
    slot.check = check;
    slot.revision = slot.revision.wrapping_add(1);
}

/// Once per launch: says so when a newer app or newer plugins are waiting.
pub fn poll_startup(s: &mut App) -> bool {
    if s.kernel.slots.untracked(&UPDATES).started {
        return false;
    }
    s.kernel.slots.get_mut(&UPDATES).started = true;
    #[cfg(not(target_arch = "wasm32"))]
    if plugins_on_disk_outdated() {
        notify(s, "Plugin updates available", "This app has newer enhancement plugins.".to_owned());
    }
    run_check(s, true);
    true
}

/// A notice whose button opens Settings › Enhancements. It stays longer than a plain one, to leave time to press it.
#[cfg(not(target_arch = "wasm32"))]
fn notify(s: &mut App, title: &str, description: String) {
    let entry = Entry {
        action: Some(ToastAction::Custom(DesktopToastAction::OpenEnhancements)),
        ..Entry::new(title, Some(description), false)
    };
    status_toast::show(s, entry, Some(20.0));
}

pub fn check(s: &mut App) {
    run_check(s, false);
}

fn run_check(s: &mut App, announce: bool) {
    let Some(commit) = crate::updater::build_commit() else { return };
    if matches!(s.kernel.slots.untracked(&UPDATES).check, BuildCheck::Checking) {
        return;
    }
    set(s, BuildCheck::Checking);
    let deliver = s.deliverer();
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = std::thread::Builder::new().name("enhanced-update-check".to_owned()).spawn(move || {
            let check = compare(commit);
            deliver(Box::new(move |s: &mut App, tx: &mut rune::Tx| {
                if announce && let BuildCheck::Behind { commits, .. } = &check {
                    let noun = if *commits == 1 { "commit" } else { "commits" };
                    notify(s, "OpenCode Enhanced update available", format!("{commits} new {noun} on your fork."));
                }
                set(s, check);
                tx.instant();
            }));
        });
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (commit, announce, deliver);
    }
}

/// Asks GitHub how far this build is behind the fork's `dev`. The second page leaves out the changed files, which can
/// take megabytes.
#[cfg(not(target_arch = "wasm32"))]
fn compare(commit: &str) -> BuildCheck {
    let agent = net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(std::time::Duration::from_secs(12)))
            .http_status_as_error(false)
            .build(),
    );
    let url = format!("https://api.github.com/repos/wavedevgit/opencode/compare/{commit}...dev?per_page=1&page=2");
    let mut response = match agent
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "opencode-enhanced")
        .call()
    {
        Ok(response) => response,
        Err(error) => return BuildCheck::Failed(format!("Could not reach GitHub ({error}).")),
    };
    match response.status().as_u16() {
        200 => {}
        404 => return BuildCheck::Unpublished,
        403 | 429 => return BuildCheck::Failed("GitHub is limiting checks from this network. Try again later.".to_owned()),
        status => return BuildCheck::Failed(format!("GitHub answered with an error ({status}).")),
    }
    let Some(ahead) = response
        .body_mut()
        .read_to_string()
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|body| body["ahead_by"].as_u64())
    else {
        return BuildCheck::Failed("GitHub's answer could not be read.".to_owned());
    };
    if ahead == 0 {
        return BuildCheck::UpToDate;
    }
    BuildCheck::Behind { commits: ahead, url: format!("https://github.com/wavedevgit/opencode/compare/{commit}...dev") }
}

#[cfg(not(target_arch = "wasm32"))]
fn plugins_on_disk_outdated() -> bool {
    let Some(dir) = super::plugin_install_dir() else {
        return false;
    };
    super::BUNDLED_PLUGINS.iter().any(|(file, _)| {
        std::fs::read_to_string(dir.join(file))
            .is_ok_and(|source| plugin_install::outdated(file, plugin_install::installed(&source).as_ref()))
    })
}

/// What the companion plugin says is installed on `srv`. Plugins load after the server answers, so a missing reply is
/// asked for again briefly; one from before plugins carried a commit never answers.
#[cfg(not(target_arch = "wasm32"))]
pub(super) async fn installed_on(srv: &Server) -> Option<Versions> {
    let timeout = std::time::Duration::from_secs(5);
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(700));
        }
        let Ok((200..300, Some(body), _)) = srv
            .plugin_request("POST", "/api/rpc/enhancements/versions", Some(json!({ "input": {} })), None, &[], Some(timeout))
            .await
        else {
            continue;
        };
        let plugins = body["output"]["plugins"].as_object()?;
        return Some(
            plugins
                .iter()
                .map(|(file, value)| {
                    let stamp = value["commit"]
                        .as_str()
                        .zip(value["time"].as_i64())
                        .map(|(commit, time)| Stamp { commit: commit.to_owned(), time });
                    (file.clone(), stamp)
                })
                .collect(),
        );
    }
    None
}

/// The versions a server has right after an install, before its plugins reload.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn just_installed() -> Versions {
    super::BUNDLED_PLUGINS.iter().map(|(file, _)| ((*file).to_owned(), plugin_install::bundled(file))).collect()
}
