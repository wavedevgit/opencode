//! Bounded local session scanner for other installed AI coding harnesses (Claude Code, Codex CLI,
//! Gemini CLI) plus `~/.opencode/enhancements-prefs.json` preference persistence.

use opencode_feature_settings::pages::usage_tokens::TokenCounts;

#[cfg(not(target_arch = "wasm32"))]
use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_arch = "wasm32"))]
use std::time::UNIX_EPOCH;

#[cfg(not(target_arch = "wasm32"))]
use serde_json::Value;

#[cfg(not(target_arch = "wasm32"))]
const PREFS_FILENAME: &str = "enhancements-prefs.json";
#[cfg(not(target_arch = "wasm32"))]
const PREF_KEY_INCLUDE_HARNESSES: &str = "usage_include_other_harnesses";
#[cfg(not(target_arch = "wasm32"))]
const MAX_SCAN_DEPTH: usize = 6;
#[cfg(not(target_arch = "wasm32"))]
const MAX_FILES_PER_HARNESS: usize = 200;
#[cfg(not(target_arch = "wasm32"))]
const MAX_SESSION_FILE_BYTES: u64 = 16 * 1024 * 1024;

pub struct HarnessSession {
    pub id: String,
    pub title: String,
    pub harness: String,
    pub provider: String,
    pub model_id: String,
    pub updated: i64,
    pub tokens: TokenCounts,
}

#[cfg(not(target_arch = "wasm32"))]
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

#[cfg(not(target_arch = "wasm32"))]
fn prefs_path() -> Option<PathBuf> {
    Some(home_dir()?.join(".opencode").join(PREFS_FILENAME))
}

#[cfg(not(target_arch = "wasm32"))]
pub fn load_include_other_harnesses() -> bool {
    let Some(path) = prefs_path() else { return false };
    let Ok(raw) = std::fs::read_to_string(path) else { return false };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else { return false };
    val.get(PREF_KEY_INCLUDE_HARNESSES).and_then(Value::as_bool) == Some(true)
}

#[cfg(target_arch = "wasm32")]
pub fn load_include_other_harnesses() -> bool {
    false
}

#[cfg(not(target_arch = "wasm32"))]
pub fn persist_include_other_harnesses(enabled: bool) {
    let Some(path) = prefs_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut map = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default();
    map.insert(PREF_KEY_INCLUDE_HARNESSES.to_owned(), Value::Bool(enabled));
    if let Ok(json) = serde_json::to_string_pretty(&Value::Object(map)) {
        let _ = std::fs::write(path, json);
    }
}

#[cfg(target_arch = "wasm32")]
pub fn persist_include_other_harnesses(_enabled: bool) {}

#[cfg(target_arch = "wasm32")]
pub fn scan_local_harnesses() -> Vec<HarnessSession> {
    Vec::new()
}

#[cfg(not(target_arch = "wasm32"))]
pub fn scan_local_harnesses() -> Vec<HarnessSession> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    let mut out = Vec::new();

    let claude_root = home.join(".claude").join("projects");
    for (path, mtime) in walk_bounded(&claude_root, |_, name| name.ends_with(".jsonl")) {
        if let Some(s) = parse_claude_file(&path, mtime) {
            out.push(s);
        }
    }

    let codex_root = home.join(".codex").join("sessions");
    for (path, mtime) in walk_bounded(&codex_root, |_, name| name.ends_with(".jsonl")) {
        if let Some(s) = parse_codex_file(&path, mtime) {
            out.push(s);
        }
    }

    let gemini_root = home.join(".gemini").join("tmp");
    for (path, mtime) in walk_bounded(&gemini_root, |full, name| {
        name.ends_with(".json")
            && full.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()) == Some("chats")
    }) {
        if let Some(s) = parse_gemini_file(&path, mtime) {
            out.push(s);
        }
    }

    out
}

#[cfg(not(target_arch = "wasm32"))]
fn walk_bounded<F>(root: &Path, match_file: F) -> Vec<(PathBuf, i64)>
where
    F: Fn(&Path, &str) -> bool,
{
    fn visit<F>(dir: &Path, depth: usize, match_file: &F, out: &mut Vec<(PathBuf, i64)>)
    where
        F: Fn(&Path, &str) -> bool,
    {
        if depth > MAX_SCAN_DEPTH || out.len() >= MAX_FILES_PER_HARNESS {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if out.len() >= MAX_FILES_PER_HARNESS {
                return;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                visit(&path, depth + 1, match_file, out);
            } else if ft.is_file() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                if !match_file(&path, name_str) {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.len() == 0 || meta.len() > MAX_SESSION_FILE_BYTES {
                    continue;
                }
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_millis() as i64);
                out.push((path, mtime));
            }
        }
    }
    let mut out = Vec::new();
    visit(root, 0, &match_file, &mut out);
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn as_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
        .or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
        .unwrap_or(0)
}

#[cfg(not(target_arch = "wasm32"))]
fn infer_provider(model_id: &str, fallback: &str) -> String {
    let m = model_id.to_ascii_lowercase();
    if m.contains("claude") {
        "anthropic"
    } else if m.contains("gpt") || m.contains("codex") || m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") {
        "openai"
    } else if m.contains("gemini") {
        "google"
    } else if m.contains("deepseek") {
        "deepseek"
    } else if m.contains("kimi") || m.contains("moonshot") {
        "moonshot"
    } else {
        fallback
    }
    .to_owned()
}

#[cfg(not(target_arch = "wasm32"))]
fn truncate_title(raw: &str) -> String {
    let clean: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() <= 80 {
        clean
    } else {
        let mut s: String = clean.chars().take(77).collect();
        s.push('…');
        s
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn extract_text_content(v: Option<&Value>) -> Option<String> {
    let v = v?;
    if let Some(s) = v.as_str() {
        let t = truncate_title(s);
        return (!t.is_empty()).then_some(t);
    }
    if let Some(arr) = v.as_array() {
        for item in arr {
            if let Some(s) = item.as_str() {
                let t = truncate_title(s);
                if !t.is_empty() {
                    return Some(t);
                }
            } else if let Some(s) = item.get("text").and_then(Value::as_str) {
                let t = truncate_title(s);
                if !t.is_empty() {
                    return Some(t);
                }
            }
        }
    }
    None
}

#[cfg(not(target_arch = "wasm32"))]
fn file_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_owned()
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_claude_file(path: &Path, mtime_ms: i64) -> Option<HarnessSession> {
    let raw = std::fs::read_to_string(path).ok()?;
    let mut by_msg_id: HashMap<String, (String, TokenCounts)> = HashMap::new();
    let mut anonymous: Vec<(String, TokenCounts)> = Vec::new();
    let mut title = String::new();
    let mut session_id = file_stem(path);
    let mut updated = mtime_ms;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(sid) = obj.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            session_id = sid.to_owned();
        }
        if let Some(ts) = obj.get("timestamp").and_then(super::fetch::parse_ts_ms) {
            updated = updated.max(ts);
        }
        if title.is_empty()
            && let Some(sum) = obj.get("summary").and_then(Value::as_str)
        {
            title = truncate_title(sum);
        }
        if title.is_empty()
            && (obj.get("type").and_then(Value::as_str) == Some("user")
                || obj.get("message").and_then(|m| m.get("role")).and_then(Value::as_str) == Some("user"))
            && let Some(t) = extract_text_content(
                obj.get("message").and_then(|m| m.get("content")).or_else(|| obj.get("content")),
            )
        {
            title = t;
        }
        let Some(msg) = obj.get("message").filter(|m| m.is_object()) else {
            continue;
        };
        let Some(u) = msg.get("usage").filter(|u| u.is_object()) else {
            continue;
        };
        let counts = TokenCounts {
            input: u.get("input_tokens").map_or(0, as_u64),
            output: u.get("output_tokens").map_or(0, as_u64),
            reasoning: 0,
            cache_read: u.get("cache_read_input_tokens").map_or(0, as_u64),
            cache_write: u.get("cache_creation_input_tokens").map_or(0, as_u64),
        };
        if counts.total() == 0 {
            continue;
        }
        let model = msg
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("claude")
            .to_owned();
        if let Some(mid) = msg.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            by_msg_id.insert(mid.to_owned(), (model, counts));
        } else {
            anonymous.push((model, counts));
        }
    }

    let mut totals = TokenCounts::default();
    let mut by_model: HashMap<String, u64> = HashMap::new();
    for (model, counts) in by_msg_id.into_values().chain(anonymous) {
        totals.add_assign(&counts);
        *by_model.entry(model).or_insert(0) += counts.total();
    }
    if totals.total() == 0 {
        return None;
    }
    let primary_model = by_model
        .into_iter()
        .max_by_key(|(_, n)| *n)
        .map_or_else(|| "claude".to_owned(), |(m, _)| m);

    Some(HarnessSession {
        id: format!("claude:{session_id}"),
        title: if title.is_empty() { file_stem(path) } else { title },
        harness: "Claude Code".to_owned(),
        provider: infer_provider(&primary_model, "anthropic"),
        model_id: primary_model,
        updated,
        tokens: totals,
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn extract_codex_usage(v: Option<&Value>) -> Option<TokenCounts> {
    let u = v?.as_object()?;
    let counts = TokenCounts {
        input: u.get("input_tokens").map_or(0, as_u64),
        output: u.get("output_tokens").map_or(0, as_u64),
        reasoning: u.get("reasoning_output_tokens").map_or(0, as_u64),
        cache_read: u
            .get("cached_input_tokens")
            .or_else(|| u.get("cache_read_input_tokens"))
            .map_or(0, as_u64),
        cache_write: 0,
    };
    (counts.total() > 0).then_some(counts)
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_codex_file(path: &Path, mtime_ms: i64) -> Option<HarnessSession> {
    let raw = std::fs::read_to_string(path).ok()?;
    let mut session_id = file_stem(path);
    let mut title = String::new();
    let mut model = "codex".to_owned();
    let mut updated = mtime_ms;
    let mut cumulative: Option<TokenCounts> = None;
    let mut summed = TokenCounts::default();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(ts) = obj.get("timestamp").and_then(super::fetch::parse_ts_ms) {
            updated = updated.max(ts);
        }
        let payload = obj.get("payload").filter(|p| p.is_object());
        if obj.get("type").and_then(Value::as_str) == Some("session_meta")
            && let Some(p) = payload
        {
            if let Some(sid) = p.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                session_id = sid.to_owned();
            }
            if title.is_empty()
                && let Some(cwd) = p.get("cwd").and_then(Value::as_str)
                && let Some(base) = Path::new(cwd).file_name().and_then(|s| s.to_str())
            {
                title = truncate_title(base);
            }
        }
        if let Some(m) = payload
            .and_then(|p| p.get("model"))
            .or_else(|| obj.get("model"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            model = m.to_owned();
        }
        if title.is_empty()
            && obj.get("type").and_then(Value::as_str) == Some("response_item")
            && payload.and_then(|p| p.get("role")).and_then(Value::as_str) == Some("user")
            && let Some(t) = extract_text_content(payload.and_then(|p| p.get("content")))
        {
            title = t;
        }
        let info = payload.and_then(|p| p.get("info")).filter(|i| i.is_object());
        if let Some(m) = info.and_then(|i| i.get("model")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            model = m.to_owned();
        }
        if let Some(tot) = extract_codex_usage(
            info.and_then(|i| i.get("total_token_usage"))
                .or_else(|| obj.get("total_token_usage")),
        ) {
            if cumulative.as_ref().is_none_or(|cur| tot.total() >= cur.total()) {
                cumulative = Some(tot);
            }
            continue;
        }
        if let Some(step) = extract_codex_usage(
            info.and_then(|i| i.get("last_token_usage"))
                .or_else(|| payload.and_then(|p| p.get("usage")))
                .or_else(|| obj.get("usage"))
                .or_else(|| obj.get("token_count")),
        ) {
            summed.add_assign(&step);
        }
    }

    let totals = cumulative.unwrap_or(summed);
    if totals.total() == 0 {
        return None;
    }
    Some(HarnessSession {
        id: format!("codex:{session_id}"),
        title: if title.is_empty() { file_stem(path) } else { title },
        harness: "Codex".to_owned(),
        provider: infer_provider(&model, "openai"),
        model_id: model,
        updated,
        tokens: totals,
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_gemini_file(path: &Path, mtime_ms: i64) -> Option<HarnessSession> {
    let raw = std::fs::read_to_string(path).ok()?;
    let data: Value = serde_json::from_str(&raw).ok()?;
    let msgs = data.get("messages")?.as_array()?;

    let mut totals = TokenCounts::default();
    let mut by_model: HashMap<String, u64> = HashMap::new();
    let mut title = data
        .get("summary")
        .and_then(Value::as_str)
        .map(truncate_title)
        .unwrap_or_default();
    let mut updated = data
        .get("lastUpdated")
        .or_else(|| data.get("startTime"))
        .and_then(super::fetch::parse_ts_ms)
        .unwrap_or(mtime_ms);

    for m in msgs {
        if let Some(ts) = m.get("timestamp").and_then(super::fetch::parse_ts_ms) {
            updated = updated.max(ts);
        }
        if title.is_empty()
            && (m.get("type").and_then(Value::as_str) == Some("user")
                || m.get("role").and_then(Value::as_str) == Some("user"))
            && let Some(t) = extract_text_content(m.get("content"))
        {
            title = t;
        }
        let Some(tok) = m.get("tokens").filter(|t| t.is_object()) else {
            continue;
        };
        let counts = TokenCounts {
            input: tok.get("input").map_or(0, as_u64),
            output: tok.get("output").map_or(0, as_u64),
            reasoning: tok.get("thoughts").map_or(0, as_u64),
            cache_read: tok.get("cached").map_or(0, as_u64),
            cache_write: 0,
        };
        if counts.total() == 0 {
            continue;
        }
        totals.add_assign(&counts);
        let model = m
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("gemini")
            .to_owned();
        *by_model.entry(model).or_insert(0) += counts.total();
    }

    if totals.total() == 0 {
        return None;
    }
    let primary_model = by_model
        .into_iter()
        .max_by_key(|(_, n)| *n)
        .map_or_else(|| "gemini".to_owned(), |(m, _)| m);
    let session_id = data
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map_or_else(|| file_stem(path), str::to_owned);

    Some(HarnessSession {
        id: format!("gemini:{session_id}"),
        title: if title.is_empty() { file_stem(path) } else { title },
        harness: "Gemini CLI".to_owned(),
        provider: infer_provider(&primary_model, "google"),
        model_id: primary_model,
        updated,
        tokens: totals,
    })
}
