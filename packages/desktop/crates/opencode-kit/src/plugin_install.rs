//! Installs bundled TypeScript server plugins without loading their old JavaScript copies too.

use std::path::Path;
use std::sync::OnceLock;

const STAMP: &str = "// OpenCode Enhanced plugin, commit ";

/// `file=commit@unix-time` pairs joined by `;`, from the build.
static BUNDLED: OnceLock<&'static str> = OnceLock::new();

/// The commit a plugin's code last changed in, and when. A `+` ends the commit of code with changes not committed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stamp {
    pub commit: String,
    pub time: i64,
}

impl Stamp {
    pub fn short(&self) -> &str {
        self.commit.get(..10).unwrap_or(&self.commit)
    }
}

pub fn set_bundled(stamps: &'static str) {
    let _ = BUNDLED.set(stamps);
}

/// The stamp of this build's copy of plugin `file`, when the build knew its commit.
pub fn bundled(file: &str) -> Option<Stamp> {
    BUNDLED.get()?.split(';').find_map(|entry| {
        let (commit, time) = entry.strip_prefix(file)?.strip_prefix('=')?.split_once('@')?;
        Some(Stamp { commit: commit.to_owned(), time: time.parse().ok()? })
    })
}

/// `source` as it is installed: with its stamp as the first line.
pub fn stamped(file: &str, source: &str) -> String {
    match bundled(file) {
        Some(stamp) => format!("{STAMP}{} at {}\n{source}", stamp.commit, stamp.time),
        None => source.to_owned(),
    }
}

/// The stamp of an installed plugin's `source`; `None` for one installed before plugins carried it.
pub fn installed(source: &str) -> Option<Stamp> {
    let (commit, time) = source.lines().next()?.strip_prefix(STAMP)?.split_once(" at ")?;
    Some(Stamp { commit: commit.to_owned(), time: time.parse().ok()? })
}

/// Whether this build has a newer copy of plugin `file` than the one installed.
pub fn outdated(file: &str, installed: Option<&Stamp>) -> bool {
    bundled(file).is_some_and(|new| installed.is_none_or(|old| old.commit != new.commit && old.time < new.time))
}

pub fn write(path: &Path, source: &str) -> Result<(), String> {
    let file = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    let source = stamped(file, source);
    let legacy = path.with_extension("js");
    let backup = legacy.with_extension("js.pre-typescript");
    let migrate = legacy.is_file();
    if migrate && backup.exists() {
        return Err(format!(
            "Cannot preserve {}: backup {} already exists",
            legacy.display(),
            backup.display()
        ));
    }
    let pending = path.with_extension("ts.installing");
    std::fs::write(&pending, source)
        .map_err(|error| format!("Could not write {}: {error}", pending.display()))?;
    std::fs::rename(&pending, path)
        .map_err(|error| format!("Could not install {}: {error}", path.display()))?;
    if migrate {
        std::fs::rename(&legacy, &backup).map_err(|error| {
            format!(
                "Could not preserve {} as {}: {error}",
                legacy.display(),
                backup.display()
            )
        })?;
    }
    Ok(())
}
