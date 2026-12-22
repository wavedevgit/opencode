//! Installs bundled TypeScript server plugins without loading their old JavaScript copies too.

use std::path::Path;

pub fn write(path: &Path, source: &str) -> Result<(), String> {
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
