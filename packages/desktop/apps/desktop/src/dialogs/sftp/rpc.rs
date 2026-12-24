//! RPC client and helpers for the standalone `opencode-sftp` OpenCode server plugin
//! (`POST /api/rpc/sftp/<method>`).

use std::time::Duration;

use opencode_kit::client::Server;
use serde_json::{Map, Value, json};

const RPC_TIMEOUT: Duration = Duration::from_secs(35);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RpcError {
    PluginMissing,
    Message(String),
}

impl RpcError {
    pub fn into_message(self) -> String {
        match self {
            Self::PluginMissing => "The SFTP plugin is not installed on this server yet.".to_owned(),
            Self::Message(msg) => msg,
        }
    }
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if !cleaned.len().is_multiple_of(4) {
        return Err("Received invalid file data from the server.".to_owned());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Received invalid file data from the server.".to_owned())?;
        let b = val(chunk[1]).ok_or_else(|| "Received invalid file data from the server.".to_owned())?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| "Received invalid file data from the server.".to_owned())?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]).ok_or_else(|| "Received invalid file data from the server.".to_owned())?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

pub fn format_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

pub fn parent_path(current: &str) -> String {
    let trimmed = current.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "/" || trimmed == "." {
        return if current.starts_with('/') { "/".to_owned() } else { ".".to_owned() };
    }
    let sep = if trimmed.contains('\\') && !trimmed.contains('/') { '\\' } else { '/' };
    match trimmed.rfind(sep) {
        Some(0) => "/".to_owned(),
        Some(idx) => trimmed[..idx].to_owned(),
        None => ".".to_owned(),
    }
}

pub fn join_remote_path(dir: &str, name: &str) -> String {
    let base = dir.trim();
    if base.is_empty() || base == "." {
        return name.to_owned();
    }
    if base == "/" {
        return format!("/{name}");
    }
    let sep = if base.contains('\\') && !base.contains('/') { '\\' } else { '/' };
    format!("{}{sep}{name}", base.trim_end_matches(['/', '\\']))
}

fn extract_error_message(json_body: Option<&Value>, text_body: &str, status: u16) -> String {
    if let Some(val) = json_body {
        for key in ["message", "error"] {
            if let Some(msg) = val.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                return msg.trim().to_owned();
            }
            if let Some(msg) = val
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                return msg.trim().to_owned();
            }
        }
    }
    let trimmed = text_body.trim();
    if !trimmed.is_empty() && trimmed.len() <= 240 {
        return trimmed.to_owned();
    }
    format!("Request failed (HTTP {status}).")
}

fn is_plugin_missing(status: u16, json_body: Option<&Value>, text_body: &str) -> bool {
    if status == 404 {
        return true;
    }
    let text_lower = text_body.to_ascii_lowercase();
    if text_lower.contains("rpc.unavailable") || text_lower.contains("rpc not found") {
        return true;
    }
    if let Some(val) = json_body {
        let code = val
            .get("code")
            .or_else(|| val.get("error").and_then(|e| e.get("code")))
            .and_then(Value::as_str)
            .unwrap_or("");
        if code.eq_ignore_ascii_case("rpc.unavailable") || code.eq_ignore_ascii_case("not_found") {
            return true;
        }
    }
    false
}

async fn call_rpc(
    srv: &Server,
    method: &str,
    input: Map<String, Value>,
    timeout: Duration,
) -> Result<Value, RpcError> {
    let path = format!("/api/rpc/sftp/{method}");
    let body = json!({ "input": Value::Object(input) });
    let (status, json_body, text_body) = srv
        .plugin_request("POST", &path, Some(body), None, &[], Some(timeout))
        .await
        .map_err(|e| RpcError::Message(format!("Could not reach the server: {e}")))?;
    if !(200..300).contains(&status) {
        if is_plugin_missing(status, json_body.as_ref(), &text_body) {
            return Err(RpcError::PluginMissing);
        }
        return Err(RpcError::Message(extract_error_message(json_body.as_ref(), &text_body, status)));
    }
    let raw = json_body.ok_or_else(|| RpcError::Message("Server returned an empty response.".to_owned()))?;
    Ok(raw.get("output").cloned().unwrap_or(raw))
}

fn parse_entry(v: &Value) -> Option<SftpEntry> {
    let obj = v.as_object()?;
    let name = obj.get("name").and_then(Value::as_str)?.to_owned();
    let path = obj.get("path").and_then(Value::as_str).unwrap_or(&name).to_owned();
    let is_dir = obj.get("isDir").and_then(Value::as_bool).unwrap_or(false);
    let size = obj.get("size").and_then(Value::as_u64).unwrap_or(0);
    let modified = obj.get("modified").and_then(Value::as_str).unwrap_or("").to_owned();
    Some(SftpEntry { name, path, is_dir, size, modified })
}

pub async fn list_dir(srv: &Server, path: &str) -> Result<(String, Vec<SftpEntry>), RpcError> {
    let mut input = Map::new();
    if !path.trim().is_empty() {
        input.insert("path".to_owned(), Value::String(path.trim().to_owned()));
    }
    let out = call_rpc(srv, "list", input, RPC_TIMEOUT).await?;
    let resolved_path = out
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(path)
        .to_owned();
    let entries = out
        .get("entries")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_entry).collect())
        .unwrap_or_default();
    Ok((resolved_path, entries))
}

pub async fn download_file(srv: &Server, remote_path: &str) -> Result<(String, Vec<u8>), RpcError> {
    let mut input = Map::new();
    input.insert("remotePath".to_owned(), Value::String(remote_path.to_owned()));
    let out = call_rpc(srv, "download", input, TRANSFER_TIMEOUT).await?;
    let name = out
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("download")
        .to_owned();
    let encoded = out
        .get("contentBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::Message("Server did not return file contents.".to_owned()))?;
    let bytes = base64_decode(encoded).map_err(RpcError::Message)?;
    Ok((name, bytes))
}

pub struct FolderEntry {
    pub rel_path: String,
    pub is_dir: bool,
    pub bytes: Vec<u8>,
}

/// Whether a name the server sent stays inside the folder it is joined to. `:` is refused for Windows drive
/// prefixes (`C:x` replaces the whole path when joined) and alternate data streams.
fn is_safe_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0'])
        && !(cfg!(windows) && name.contains(':'))
}

pub async fn download_folder(srv: &Server, remote_path: &str) -> Result<(String, Vec<FolderEntry>), RpcError> {
    let mut input = Map::new();
    input.insert("remotePath".to_owned(), Value::String(remote_path.to_owned()));
    let out = call_rpc(srv, "downloadFolder", input, TRANSFER_TIMEOUT).await?;
    let name = out
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| is_safe_segment(s))
        .unwrap_or("folder")
        .to_owned();
    let arr = out
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| RpcError::Message("Server did not return folder contents.".to_owned()))?;
    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else { continue };
        let Some(rel_path) = obj.get("relPath").and_then(Value::as_str) else { continue };
        if !rel_path.split(['/', '\\']).all(is_safe_segment) {
            continue;
        }
        let is_dir = obj.get("isDir").and_then(Value::as_bool).unwrap_or(false);
        let bytes = if is_dir {
            Vec::new()
        } else {
            let encoded = obj.get("contentBase64").and_then(Value::as_str).unwrap_or("");
            base64_decode(encoded).map_err(RpcError::Message)?
        };
        entries.push(FolderEntry { rel_path: rel_path.to_owned(), is_dir, bytes });
    }
    Ok((name, entries))
}

#[cfg(not(target_arch = "wasm32"))]
pub fn write_folder_entries(
    dest_parent: &std::path::Path,
    folder_name: &str,
    entries: &[FolderEntry],
) -> Result<(usize, std::path::PathBuf), RpcError> {
    let root_dir = dest_parent.join(folder_name);
    std::fs::create_dir_all(&root_dir)
        .map_err(|e| RpcError::Message(format!("Could not create {}: {e}", root_dir.display())))?;
    let mut file_count = 0usize;
    for entry in entries {
        let target = root_dir.join(&entry.rel_path);
        if entry.is_dir {
            std::fs::create_dir_all(&target)
                .map_err(|e| RpcError::Message(format!("Could not create folder: {e}")))?;
        } else {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| RpcError::Message(format!("Could not create folder: {e}")))?;
            }
            std::fs::write(&target, &entry.bytes)
                .map_err(|e| RpcError::Message(format!("Could not write file: {e}")))?;
            file_count += 1;
        }
    }
    Ok((file_count, root_dir))
}

pub async fn upload_file(
    srv: &Server,
    remote_dir: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<String, RpcError> {
    let mut input = Map::new();
    input.insert("remoteDir".to_owned(), Value::String(remote_dir.to_owned()));
    input.insert("fileName".to_owned(), Value::String(file_name.to_owned()));
    input.insert("contentBase64".to_owned(), Value::String(base64_encode(bytes)));
    let out = call_rpc(srv, "upload", input, TRANSFER_TIMEOUT).await?;
    let remote_path = out
        .get("remotePath")
        .and_then(Value::as_str)
        .unwrap_or(file_name)
        .to_owned();
    Ok(remote_path)
}

pub async fn create_folder(srv: &Server, remote_path: &str) -> Result<String, RpcError> {
    let mut input = Map::new();
    input.insert("remotePath".to_owned(), Value::String(remote_path.to_owned()));
    let out = call_rpc(srv, "mkdir", input, RPC_TIMEOUT).await?;
    Ok(out.get("remotePath").and_then(Value::as_str).unwrap_or(remote_path).to_owned())
}

pub async fn rename_entry(srv: &Server, old_path: &str, new_path: &str) -> Result<String, RpcError> {
    let mut input = Map::new();
    input.insert("oldPath".to_owned(), Value::String(old_path.to_owned()));
    input.insert("newPath".to_owned(), Value::String(new_path.to_owned()));
    let out = call_rpc(srv, "rename", input, RPC_TIMEOUT).await?;
    Ok(out.get("newPath").and_then(Value::as_str).unwrap_or(new_path).to_owned())
}

#[cfg(not(target_arch = "wasm32"))]
/// Installs the SFTP plugin for all of a server's projects, so a remote install names no project folder: the one open
/// here may not exist there.
pub async fn install_sftp_plugin(is_local: bool, srv: &Server) -> Result<(), String> {
    let source = crate::dialogs::enhancements::SFTP_PLUGIN_SOURCE;
    if is_local {
        let Some(home) = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(std::path::PathBuf::from)
        else {
            return Err("Could not find your home folder.".to_owned());
        };
        let mut dirs = Vec::new();
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            dirs.push(std::path::PathBuf::from(xdg).join("opencode").join("plugins"));
        } else {
            dirs.push(home.join(".config").join("opencode").join("plugins"));
        }
        dirs.push(home.join(".opencode").join("plugins"));
        for dir in dirs {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
            let target = dir.join("opencode-sftp.ts");
            opencode_kit::plugin_install::write(&target, source)?;
        }
        std::thread::sleep(Duration::from_millis(650));
        return Ok(());
    }

    let encoded = base64_encode(opencode_kit::plugin_install::stamped("opencode-sftp.ts", source).as_bytes());
    let script = format!(
        "set -e; CFG=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/opencode/plugins\"; ALT=\"$HOME/.opencode/plugins\"; mkdir -p \"$CFG\" \"$ALT\"; for D in \"$CFG\" \"$ALT\"; do if [ -f \"$D/opencode-sftp.js\" ]; then test ! -e \"$D/opencode-sftp.js.pre-typescript\"; fi; done; printf '%s' '{encoded}' | base64 -d | tee \"$CFG/opencode-sftp.ts.installing\" \"$ALT/opencode-sftp.ts.installing\" >/dev/null; for D in \"$CFG\" \"$ALT\"; do mv \"$D/opencode-sftp.ts.installing\" \"$D/opencode-sftp.ts\"; if [ -f \"$D/opencode-sftp.js\" ]; then mv \"$D/opencode-sftp.js\" \"$D/opencode-sftp.js.pre-typescript\"; fi; done"
    );
    let body = json!({ "command": script, "timeout": 20_000 });
    let (status, json_body, text_body) = srv
        .plugin_request("POST", "/api/shell", Some(body), None, &[], Some(Duration::from_secs(15)))
        .await
        .map_err(|e| format!("Could not start remote installer: {e}"))?;
    if !(200..300).contains(&status) {
        return Err(format!("Remote installer failed (HTTP {status}): {text_body}"));
    }
    let shell_id = json_body
        .as_ref()
        .and_then(|v| v.get("data").unwrap_or(v).get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "Remote installer response was incomplete.".to_owned())?
        .to_owned();

    let poll_path = format!("/api/shell/{shell_id}");
    let mut exit_code: Option<i64> = None;
    for _ in 0..80 {
        if let Ok((st, Some(val), _)) =
            srv.plugin_request("GET", &poll_path, None, None, &[], Some(Duration::from_secs(5))).await
            && (200..300).contains(&st)
        {
            let data = val.get("data").unwrap_or(&val);
            let state = data.get("status").and_then(Value::as_str).unwrap_or("");
            if state != "running" {
                exit_code = data.get("exit").and_then(Value::as_i64);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let _ = srv.plugin_request("DELETE", &poll_path, None, None, &[], Some(Duration::from_secs(5))).await;
    match exit_code {
        Some(0) => {
            std::thread::sleep(Duration::from_millis(650));
            Ok(())
        }
        Some(code) => Err(format!("Remote installer exited with code {code}.")),
        None => Err("Timed out waiting for the remote server to install the SFTP plugin.".to_owned()),
    }
}
