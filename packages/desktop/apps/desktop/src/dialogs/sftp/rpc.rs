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
pub struct SftpProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity_file: Option<String>,
    pub source: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ConnectionMode {
    #[default]
    Server,
    SshProfile(String),
    SshAdHoc {
        host: String,
        port: Option<u16>,
        user: Option<String>,
        identity_file: Option<String>,
    },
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

fn attach_mode(input: &mut Map<String, Value>, mode: &ConnectionMode) {
    match mode {
        ConnectionMode::Server => {
            input.insert("mode".to_owned(), Value::String("server".to_owned()));
        }
        ConnectionMode::SshProfile(profile_id) => {
            input.insert("mode".to_owned(), Value::String("ssh".to_owned()));
            input.insert("profileId".to_owned(), Value::String(profile_id.clone()));
        }
        ConnectionMode::SshAdHoc { host, port, user, identity_file } => {
            input.insert("mode".to_owned(), Value::String("ssh".to_owned()));
            input.insert("host".to_owned(), Value::String(host.clone()));
            if let Some(p) = port {
                input.insert("port".to_owned(), Value::from(*p));
            }
            if let Some(u) = user.as_deref().filter(|s| !s.is_empty()) {
                input.insert("user".to_owned(), Value::String(u.to_owned()));
            }
            if let Some(id) = identity_file.as_deref().filter(|s| !s.is_empty()) {
                input.insert("identityFile".to_owned(), Value::String(id.to_owned()));
            }
        }
    }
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

fn parse_profile(v: &Value) -> Option<SftpProfile> {
    let obj = v.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?.to_owned();
    let host = obj.get("host").and_then(Value::as_str)?.to_owned();
    let name = obj.get("name").and_then(Value::as_str).unwrap_or(&host).to_owned();
    let port = obj.get("port").and_then(Value::as_u64).and_then(|n| u16::try_from(n).ok());
    let user = obj.get("user").and_then(Value::as_str).map(str::to_owned);
    let identity_file = obj.get("identityFile").and_then(Value::as_str).map(str::to_owned);
    let source = obj.get("source").and_then(Value::as_str).unwrap_or("saved").to_owned();
    Some(SftpProfile { id, name, host, port, user, identity_file, source })
}

pub async fn list_dir(
    srv: &Server,
    mode: &ConnectionMode,
    path: &str,
) -> Result<(String, Vec<SftpEntry>), RpcError> {
    let mut input = Map::new();
    attach_mode(&mut input, mode);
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

pub async fn download_file(
    srv: &Server,
    mode: &ConnectionMode,
    remote_path: &str,
) -> Result<(String, Vec<u8>), RpcError> {
    let mut input = Map::new();
    attach_mode(&mut input, mode);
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

pub async fn upload_file(
    srv: &Server,
    mode: &ConnectionMode,
    remote_dir: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<String, RpcError> {
    let mut input = Map::new();
    attach_mode(&mut input, mode);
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

pub async fn create_folder(
    srv: &Server,
    mode: &ConnectionMode,
    remote_path: &str,
) -> Result<String, RpcError> {
    let mut input = Map::new();
    attach_mode(&mut input, mode);
    input.insert("remotePath".to_owned(), Value::String(remote_path.to_owned()));
    let out = call_rpc(srv, "mkdir", input, RPC_TIMEOUT).await?;
    Ok(out.get("remotePath").and_then(Value::as_str).unwrap_or(remote_path).to_owned())
}

pub async fn list_profiles(srv: &Server) -> Result<Vec<SftpProfile>, RpcError> {
    let mut input = Map::new();
    input.insert("action".to_owned(), Value::String("list".to_owned()));
    let out = call_rpc(srv, "profiles", input, RPC_TIMEOUT).await?;
    let profiles = out
        .get("profiles")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_profile).collect())
        .unwrap_or_default();
    Ok(profiles)
}

pub async fn save_profile(
    srv: &Server,
    name: &str,
    host: &str,
    port: Option<u16>,
    user: Option<&str>,
    identity_file: Option<&str>,
) -> Result<(SftpProfile, Vec<SftpProfile>), RpcError> {
    let mut input = Map::new();
    input.insert("action".to_owned(), Value::String("save".to_owned()));
    if !name.trim().is_empty() {
        input.insert("name".to_owned(), Value::String(name.trim().to_owned()));
    }
    input.insert("host".to_owned(), Value::String(host.trim().to_owned()));
    if let Some(p) = port {
        input.insert("port".to_owned(), Value::from(p));
    }
    if let Some(u) = user.filter(|s| !s.trim().is_empty()) {
        input.insert("user".to_owned(), Value::String(u.trim().to_owned()));
    }
    if let Some(id) = identity_file.filter(|s| !s.trim().is_empty()) {
        input.insert("identityFile".to_owned(), Value::String(id.trim().to_owned()));
    }
    let out = call_rpc(srv, "profiles", input, RPC_TIMEOUT).await?;
    let profile = out
        .get("profile")
        .and_then(parse_profile)
        .ok_or_else(|| RpcError::Message("Could not read saved SSH host.".to_owned()))?;
    let profiles = out
        .get("profiles")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_profile).collect())
        .unwrap_or_default();
    Ok((profile, profiles))
}

#[cfg(not(target_arch = "wasm32"))]
pub async fn install_sftp_plugin(
    is_local: bool,
    srv: &Server,
    active_dir: Option<&str>,
) -> Result<(), String> {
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
            let target = dir.join("opencode-sftp.js");
            std::fs::write(&target, source)
                .map_err(|e| format!("Could not write {}: {e}", target.display()))?;
        }
        std::thread::sleep(Duration::from_millis(650));
        return Ok(());
    }

    let encoded = base64_encode(source.as_bytes());
    let script = format!(
        "set -e; CFG=\"${{XDG_CONFIG_HOME:-$HOME/.config}}/opencode/plugins\"; ALT=\"$HOME/.opencode/plugins\"; mkdir -p \"$CFG\" \"$ALT\"; printf '%s' '{encoded}' | base64 -d | tee \"$CFG/opencode-sftp.js\" \"$ALT/opencode-sftp.js\" >/dev/null"
    );
    let body = json!({ "command": script, "timeout": 20_000 });
    let (status, json_body, text_body) = srv
        .plugin_request("POST", "/api/shell", Some(body), active_dir, &[], Some(Duration::from_secs(15)))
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
            srv.plugin_request("GET", &poll_path, None, active_dir, &[], Some(Duration::from_secs(5))).await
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
    let _ = srv.plugin_request("DELETE", &poll_path, None, active_dir, &[], Some(Duration::from_secs(5))).await;
    match exit_code {
        Some(0) => {
            std::thread::sleep(Duration::from_millis(650));
            Ok(())
        }
        Some(code) => Err(format!("Remote installer exited with code {code}.")),
        None => Err("Timed out waiting for the remote server to install the SFTP plugin.".to_owned()),
    }
}
