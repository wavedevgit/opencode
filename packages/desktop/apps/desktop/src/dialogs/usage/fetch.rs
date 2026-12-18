//! Zero-token multi-provider account usage fetcher (`net-trust` + OpenCode Server API).
//!
//! Reads connected accounts from `GET /api/credential` (falling back to `GET /api/integration`)
//! and queries ONLY read-only 5-hour / weekly / monthly quota and balance endpoints — never sends
//! inference requests and never exposes an AI tool.

use std::collections::BTreeMap;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::OnceLock;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

use opencode_feature_settings::pages::usage::{
    AccountUsage, AccountUsageEntry, BillingKind, CreditBalance, FetchStatus, UsageSnapshot,
    UsageWindow,
};
use opencode_kit::client::Server;
use opencode_kit::integration::location_query;
use serde_json::Value;

#[cfg(not(target_arch = "wasm32"))]
fn http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        net_trust::build_agent(
            net_trust::agent_config()
                .timeout_global(Some(Duration::from_secs(6)))
                .http_status_as_error(false)
                .build(),
        )
    })
}

/// Deterministic 8-char short ID derived from a credential ID (FNV-1a 32-bit hex).
fn short_id(raw: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for b in raw.as_bytes() {
        h ^= u32::from(*b);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

fn as_f64(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

fn parse_ts_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(if n < 1_000_000_000_000 { n.saturating_mul(1000) } else { n });
    }
    if let Some(f) = v.as_f64().filter(|f| f.is_finite()) {
        let n = f as i64;
        return Some(if n < 1_000_000_000_000 { n.saturating_mul(1000) } else { n });
    }
    parse_rfc3339_ms(v.as_str()?.trim())
}

fn parse_rfc3339_ms(s: &str) -> Option<i64> {
    let bytes = s.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    let hh: i64 = s[11..13].parse().ok()?;
    let mm: i64 = s[14..16].parse().ok()?;
    let ss: i64 = s[17..19].parse().ok()?;
    let days = days_from_civil(y, m, d);
    Some((days * 86_400 + hh * 3600 + mm * 60 + ss) * 1000)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Decodes the JSON payload (segment 1) of a JWT without external crates.
fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let payload = jwt.split('.').nth(1)?;
    let mut out = Vec::with_capacity(payload.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in payload.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    serde_json::from_slice(&out).ok()
}

fn provider_name(id: &str) -> String {
    match id {
        "opencode" => "OpenCode",
        "opencode-go" => "OpenCode Go",
        "anthropic" | "claude" | "claude-agent" => "Anthropic (Claude)",
        "openai" => "OpenAI",
        "chatgpt" | "codex" => "ChatGPT / Codex",
        "github-copilot" | "copilot" => "GitHub Copilot",
        "google" | "google-ai-plan" | "gemini" | "google-gemini-cli" => "Google AI",
        "openrouter" => "OpenRouter",
        "deepseek" => "DeepSeek",
        "moonshot" | "moonshotai" | "kimi" | "kimi-for-coding" => "Moonshot (Kimi)",
        "siliconflow" => "SiliconFlow",
        "together" | "togetherai" => "Together AI",
        "fireworks" | "fireworks-ai" => "Fireworks AI",
        "poe" => "Poe",
        "chutes" => "Chutes",
        "zai" | "z-ai" | "zai-coding-plan" | "zhipuai" => "Z.ai",
        "minimax" | "minimax-coding-plan" => "MiniMax",
        "nanogpt" | "nano-gpt" => "NanoGPT",
        "synthetic" => "Synthetic",
        "vercel" | "ai-gateway" | "gateway" => "Vercel AI Gateway",
        "requesty" => "Requesty",
        "novita" | "novita-ai" => "Novita AI",
        "xai" => "xAI",
        other => other,
    }
    .to_owned()
}

/// Default plan metadata before live API/JWT tier detection (never prints vague price ranges).
fn default_plan_and_price(provider: &str, is_oauth: bool) -> (BillingKind, String, String) {
    match provider {
        "opencode" => (BillingKind::Subscription, "OpenCode".to_owned(), String::new()),
        "opencode-go" => (BillingKind::Subscription, "OpenCode Go".to_owned(), "$10/mo".to_owned()),
        "anthropic" | "claude" | "claude-agent" => {
            if is_oauth {
                (BillingKind::Subscription, "Claude Subscription".to_owned(), String::new())
            } else {
                (BillingKind::TopUp, "API Credits".to_owned(), "Pay-as-you-go".to_owned())
            }
        }
        "openai" | "chatgpt" | "codex" => {
            if is_oauth {
                (BillingKind::Subscription, "ChatGPT Subscription".to_owned(), String::new())
            } else {
                (BillingKind::TopUp, "API Credits".to_owned(), "Pay-as-you-go".to_owned())
            }
        }
        "github-copilot" | "copilot" => (BillingKind::Subscription, "GitHub Copilot".to_owned(), String::new()),
        "google" | "google-ai-plan" | "gemini" | "google-gemini-cli" => {
            if is_oauth {
                (BillingKind::Subscription, "Google AI Pro".to_owned(), "$19.99/mo".to_owned())
            } else {
                (BillingKind::TopUp, "Gemini API".to_owned(), "Pay-as-you-go".to_owned())
            }
        }
        "poe" => (BillingKind::Subscription, "Poe".to_owned(), "$19.99/mo".to_owned()),
        "zai" | "z-ai" | "zai-coding-plan" | "zhipuai" => (BillingKind::Subscription, "GLM Coding Plan".to_owned(), "$3/mo".to_owned()),
        "minimax" | "minimax-coding-plan" => (BillingKind::Subscription, "MiniMax Coding".to_owned(), "$10/mo".to_owned()),
        "chutes" => (BillingKind::Subscription, "Chutes".to_owned(), "$3/mo".to_owned()),
        "synthetic" => (BillingKind::Subscription, "Synthetic".to_owned(), "$20/mo".to_owned()),
        "openrouter" | "deepseek" | "moonshot" | "moonshotai" | "kimi" | "kimi-for-coding" | "siliconflow"
        | "nanogpt" | "nano-gpt" | "vercel" | "ai-gateway" | "gateway" | "requesty" | "novita" | "novita-ai"
        | "together" | "togetherai" | "fireworks" | "fireworks-ai" | "xai" => {
            (BillingKind::TopUp, "Top-up".to_owned(), "Pay-as-you-go".to_owned())
        }
        _ => (BillingKind::Connected, "Connected".to_owned(), String::new()),
    }
}

fn refine_plan_price(provider: &str, raw_plan: &str) -> (String, String) {
    let lower = raw_plan.to_ascii_lowercase();
    match provider {
        "openai" | "chatgpt" | "codex" => {
            if lower.contains("pro") {
                ("ChatGPT Pro".to_owned(), "$200/mo".to_owned())
            } else if lower.contains("plus") {
                ("ChatGPT Plus".to_owned(), "$20/mo".to_owned())
            } else if lower.contains("go") {
                ("ChatGPT Go".to_owned(), "$8/mo".to_owned())
            } else if lower.contains("team") || lower.contains("business") {
                ("ChatGPT Team".to_owned(), "$25/mo".to_owned())
            } else if lower.contains("enterprise") {
                ("ChatGPT Enterprise".to_owned(), "Custom".to_owned())
            } else if lower.contains("free") {
                ("ChatGPT Free".to_owned(), "$0/mo".to_owned())
            } else {
                (raw_plan.to_owned(), String::new())
            }
        }
        "anthropic" | "claude" | "claude-agent" => {
            if lower.contains("20x") {
                ("Claude Max 20x".to_owned(), "$200/mo".to_owned())
            } else if lower.contains("5x") || lower.contains("max") {
                ("Claude Max 5x".to_owned(), "$100/mo".to_owned())
            } else if lower.contains("team") {
                ("Claude Team".to_owned(), "$25/mo".to_owned())
            } else if lower.contains("pro") {
                ("Claude Pro".to_owned(), "$20/mo".to_owned())
            } else if lower.contains("free") {
                ("Claude Free".to_owned(), "$0/mo".to_owned())
            } else {
                (raw_plan.to_owned(), String::new())
            }
        }
        "github-copilot" | "copilot" => {
            if lower.contains("pro_plus") || lower.contains("pro+") {
                ("Copilot Pro+".to_owned(), "$39/mo".to_owned())
            } else if lower.contains("enterprise") {
                ("Copilot Enterprise".to_owned(), "$39/mo".to_owned())
            } else if lower.contains("business") {
                ("Copilot Business".to_owned(), "$19/mo".to_owned())
            } else if lower.contains("free") {
                ("Copilot Free".to_owned(), "$0/mo".to_owned())
            } else if lower.contains("pro") || lower.contains("individual") {
                ("Copilot Pro".to_owned(), "$10/mo".to_owned())
            } else {
                (raw_plan.to_owned(), String::new())
            }
        }
        _ => (raw_plan.to_owned(), String::new()),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn get_json(url: &str, headers: &[(&str, &str)]) -> Result<Value, String> {
    let mut req = http_agent().get(url).header("Accept", "application/json");
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut resp = req.call().map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}"));
    }
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn post_empty_json(url: &str, headers: &[(&str, &str)]) -> Result<Value, String> {
    let mut req = http_agent()
        .post(url)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json");
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut resp = req.send("{}").map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}"));
    }
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn refresh_chatgpt_token(refresh_token: &str, client_id: &str) -> Option<String> {
    let body = format!(
        "grant_type=refresh_token&refresh_token={}&client_id={}&resource=https%3A%2F%2Fapi.openai.com%2Fv1",
        url_encode(refresh_token),
        url_encode(client_id)
    );
    let mut resp = http_agent()
        .post("https://auth.openai.com/api/accounts/oauth/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .send(body.as_str())
        .ok()?;
    if !(200..300).contains(&resp.status().as_u16()) {
        return None;
    }
    let text = resp.body_mut().read_to_string().ok()?;
    let json: Value = serde_json::from_str(&text).ok()?;
    json.get("access_token").and_then(Value::as_str).map(str::to_owned)
}

#[cfg(not(target_arch = "wasm32"))]
fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

struct CredRecord {
    id: String,
    provider: String,
    label: String,
    active: bool,
    is_oauth: bool,
    token: Option<String>,
    refresh: Option<String>,
    expires: i64,
    client_id: Option<String>,
    account_id: Option<String>,
}

fn parse_credentials(v: &Value) -> Vec<CredRecord> {
    let Some(arr) = v.get("data").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let id = item.get("id")?.as_str()?.to_owned();
            let provider = item.get("integrationID")?.as_str()?.to_ascii_lowercase();
            let label = item.get("label").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let active = item.get("active").and_then(Value::as_bool).unwrap_or(false);
            let val = item.get("value");
            let kind = val.and_then(|x| x.get("type")).and_then(Value::as_str).unwrap_or("");
            let is_oauth = kind == "oauth";
            let token = match kind {
                "oauth" => val.and_then(|x| x.get("access")).and_then(Value::as_str).map(str::to_owned),
                "key" => val.and_then(|x| x.get("key")).and_then(Value::as_str).map(str::to_owned),
                _ => None,
            };
            let refresh = val.and_then(|x| x.get("refresh")).and_then(Value::as_str).map(str::to_owned);
            let expires = val.and_then(|x| x.get("expires")).and_then(Value::as_i64).unwrap_or(0);
            let meta = val.and_then(|x| x.get("metadata"));
            let client_id = meta
                .and_then(|m| m.get("clientID").or_else(|| m.get("client_id")))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let account_id = meta
                .and_then(|m| m.get("accountId").or_else(|| m.get("account_id")).or_else(|| m.get("chatgpt_account_id")))
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(CredRecord { id, provider, label, active, is_oauth, token, refresh, expires, client_id, account_id })
        })
        .collect()
}

fn parse_integrations_fallback(v: &Value) -> Vec<CredRecord> {
    let Some(arr) = v.get("data").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(provider) = item.get("id").and_then(Value::as_str).map(str::to_ascii_lowercase) else {
            continue;
        };
        let Some(conns) = item.get("connections").and_then(Value::as_array) else {
            continue;
        };
        for c in conns {
            let id = c.get("id").and_then(Value::as_str).unwrap_or(&provider).to_owned();
            let label = c.get("label").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let active = c.get("active").and_then(Value::as_bool).unwrap_or(false);
            let is_oauth = c.get("type").and_then(Value::as_str) == Some("oauth");
            out.push(CredRecord {
                id,
                provider: provider.clone(),
                label,
                active,
                is_oauth,
                token: None,
                refresh: None,
                expires: 0,
                client_id: None,
                account_id: None,
            });
        }
    }
    out
}

fn apply_opencode_limits(usage: &mut AccountUsage, limits: Result<&Value, &str>) {
    let raw = match limits {
        Ok(v) => v,
        Err(_) => {
            usage.status = FetchStatus::Unsupported(
                "Unavailable — couldn't reach OpenCode Console right now.".to_owned(),
            );
            return;
        }
    };
    let data = if raw.get("workspace").is_some() || raw.get("go").is_some() {
        Some(raw)
    } else {
        raw.get("data").filter(|v| v.is_object())
    };
    let Some(data) = data else {
        usage.status = FetchStatus::Unsupported(
            "Unavailable — no active OpenCode Go plan or workspace budget on this account.".to_owned(),
        );
        return;
    };
    if let Some(go) = data.get("go").filter(|g| g.is_object()) {
        usage.plan_type = "OpenCode Go".to_owned();
        usage.plan_price = "$10/mo".to_owned();
        for (field, label) in [("rolling", "5-hour rolling"), ("weekly", "Weekly"), ("monthly", "Monthly")] {
            if let Some(m) = go.get(field)
                && let Some(pct) = m.get("percent").and_then(as_f64)
            {
                usage.windows.push(UsageWindow {
                    label: label.to_owned(),
                    percent: (pct as f32).clamp(0.0, 100.0),
                    limited: m.get("limited").and_then(Value::as_bool).unwrap_or(false),
                    unlimited: false,
                    remaining: None,
                    limit: None,
                    resets_at_ms: m.get("resetsAt").and_then(parse_ts_ms),
                });
            }
        }
    } else if let Some(ws) = data.get("workspace").and_then(|w| w.get("name")).and_then(Value::as_str)
        && !ws.is_empty()
    {
        usage.plan_type = format!("Console ({ws})");
        usage.plan_price = "Pay-as-you-go".to_owned();
    }
    if let Some(budgets) = data.get("budgets").and_then(Value::as_array) {
        let mut total_limit = 0.0;
        let mut total_spent = 0.0;
        for b in budgets {
            if let (Some(lim), Some(sp)) = (b.get("limit").and_then(as_f64), b.get("spent").and_then(as_f64)) {
                total_limit += lim;
                total_spent += sp;
            }
        }
        if total_limit > 0.0 {
            usage.credits = Some(CreditBalance {
                remaining: Some((total_limit - total_spent).max(0.0)),
                used: Some(total_spent),
                limit: Some(total_limit),
                currency: "USD".to_owned(),
                unit: None,
                unlimited: false,
            });
        }
    }
    usage.status = FetchStatus::Ready;
}

#[cfg(not(target_arch = "wasm32"))]
fn probe_openai_oauth(cred: &CredRecord, initial_token: &str, usage: &mut AccountUsage) {
    let now = super::now_ms();
    let mut token = initial_token.to_owned();

    // Refresh expired OAuth token if we have refresh + clientID (zero model tokens spent).
    if cred.expires > 0
        && cred.expires <= now + 30_000
        && let (Some(ref_tok), Some(cid)) = (cred.refresh.as_deref(), cred.client_id.as_deref())
        && let Some(fresh) = refresh_chatgpt_token(ref_tok, cid)
    {
        token = fresh;
    }

    // Extract exact plan & account_id from JWT claims when present.
    let mut jwt_account_id = cred.account_id.clone();
    if let Some(claims) = decode_jwt_payload(&token)
        && let Some(auth) = claims.get("https://api.openai.com/auth")
    {
        if let Some(plan) = auth.get("chatgpt_plan_type").and_then(Value::as_str) {
            let (pt, pp) = refine_plan_price(&cred.provider, plan);
            usage.plan_type = pt;
            usage.plan_price = pp;
        }
        if jwt_account_id.is_none() {
            jwt_account_id = auth.get("chatgpt_account_id").and_then(Value::as_str).map(str::to_owned);
        }
    }

    let bearer = format!("Bearer {token}");
    let mut hdrs = vec![("Authorization", bearer.as_str()), ("User-Agent", "OpenCode")];
    if let Some(aid) = jwt_account_id.as_deref() {
        hdrs.push(("ChatGPT-Account-Id", aid));
    }

    match get_json("https://chatgpt.com/backend-api/wham/usage", &hdrs) {
        Ok(d) => {
            if let Some(plan) = d.get("plan_type").and_then(Value::as_str) {
                let (pt, pp) = refine_plan_price(&cred.provider, plan);
                usage.plan_type = pt;
                usage.plan_price = pp;
            }
            if let Some(rl) = d.get("rate_limit") {
                for (k, default_lbl) in [("primary_window", "5-hour window"), ("secondary_window", "Weekly window")] {
                    if let Some(w) = rl.get(k)
                        && let Some(pct) = w.get("used_percent").and_then(as_f64)
                    {
                        let lbl = match w.get("limit_window_seconds").and_then(Value::as_i64) {
                            Some(18_000) => "5-hour window",
                            Some(604_800) => "Weekly window",
                            _ => default_lbl,
                        };
                        let pct = (pct as f32).clamp(0.0, 100.0);
                        usage.windows.push(UsageWindow {
                            label: lbl.to_owned(),
                            percent: pct,
                            limited: pct >= 100.0,
                            unlimited: false,
                            remaining: None,
                            limit: None,
                            resets_at_ms: w.get("reset_at").and_then(parse_ts_ms),
                        });
                    }
                }
            }
            if let Some(cr) = d.get("credits").filter(|c| c.get("has_credits").and_then(Value::as_bool) == Some(true)) {
                usage.credits = Some(CreditBalance {
                    remaining: cr.get("balance").and_then(as_f64),
                    used: None,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: cr.get("unlimited").and_then(Value::as_bool).unwrap_or(false),
                });
            }
            usage.status = FetchStatus::Ready;
        }
        Err(err) => {
            let reason = if err.contains("401") || err.contains("403") {
                "Unavailable — this ChatGPT sign-in doesn't allow viewing usage limits."
            } else {
                "Unavailable — couldn't reach ChatGPT right now."
            };
            usage.status = FetchStatus::Unsupported(reason.to_owned());
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn probe_provider_native(cred: &CredRecord, usage: &mut AccountUsage) {
    let Some(token) = cred.token.as_deref().filter(|t| !t.is_empty()) else {
        usage.status = FetchStatus::Unsupported("Unavailable — managed externally.".to_owned());
        return;
    };
    let bearer = format!("Bearer {token}");
    match cred.provider.as_str() {
        "anthropic" | "claude" | "claude-agent" => {
            if !cred.is_oauth {
                usage.status = FetchStatus::Unsupported("Unavailable — API keys don't include subscription usage limits.".to_owned());
                return;
            }
            if let Ok(prof) = get_json("https://api.anthropic.com/api/oauth/profile", &[("Authorization", &bearer), ("anthropic-beta", "oauth-2025-04-20")]) {
                let tier = prof
                    .get("organization")
                    .and_then(|o| o.get("rate_limit_tier").or_else(|| o.get("organization_type")))
                    .and_then(Value::as_str);
                if let Some(t) = tier {
                    let (pt, pp) = refine_plan_price(&cred.provider, t);
                    usage.plan_type = pt;
                    usage.plan_price = pp;
                }
            }
            match get_json("https://api.anthropic.com/api/oauth/usage", &[("Authorization", &bearer), ("anthropic-beta", "oauth-2025-04-20")]) {
                Ok(d) => {
                    for (k, lbl) in [("five_hour", "5-hour window"), ("seven_day", "7-day window"), ("seven_day_opus", "7-day Opus"), ("seven_day_sonnet", "7-day Sonnet")] {
                        if let Some(w) = d.get(k)
                            && let Some(pct) = w.get("utilization").and_then(as_f64)
                        {
                            let pct = (pct as f32).clamp(0.0, 100.0);
                            usage.windows.push(UsageWindow {
                                label: lbl.to_owned(),
                                percent: pct,
                                limited: pct >= 100.0,
                                unlimited: false,
                                remaining: None,
                                limit: None,
                                resets_at_ms: w.get("resets_at").and_then(parse_ts_ms),
                            });
                        }
                    }
                    if let Some(ex) = d.get("extra_usage").filter(|e| e.get("is_enabled").and_then(Value::as_bool) == Some(true)) {
                        usage.credits = Some(CreditBalance {
                            remaining: None,
                            used: ex.get("used_credits").and_then(as_f64),
                            limit: ex.get("monthly_limit").and_then(as_f64),
                            currency: "USD".to_owned(),
                            unit: None,
                            unlimited: false,
                        });
                    }
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("Claude usage check failed ({e})")),
            }
        }
        "openai" | "chatgpt" | "codex" => {
            if cred.is_oauth {
                probe_openai_oauth(cred, token, usage);
            } else {
                usage.status = FetchStatus::Unsupported("Unavailable — API keys don't include subscription usage limits.".to_owned());
            }
        }
        "github-copilot" | "copilot" => {
            let auth = format!("token {token}");
            match get_json("https://api.github.com/copilot_internal/user", &[("Authorization", &auth), ("Editor-Version", "vscode/1.99.0")]) {
                Ok(d) => {
                    if let Some(plan) = d.get("copilot_plan").and_then(Value::as_str) {
                        let (pt, pp) = refine_plan_price(&cred.provider, plan);
                        usage.plan_type = pt;
                        usage.plan_price = pp;
                    }
                    let reset_ms = d.get("quota_reset_date").and_then(parse_ts_ms);
                    if let Some(snaps) = d.get("quota_snapshots") {
                        for (k, lbl) in [("premium_interactions", "Premium requests"), ("chat", "Chat"), ("completions", "Completions")] {
                            if let Some(s) = snaps.get(k) {
                                if s.get("unlimited").and_then(Value::as_bool) == Some(true) {
                                    usage.windows.push(UsageWindow {
                                        label: lbl.to_owned(),
                                        percent: 0.0,
                                        limited: false,
                                        unlimited: true,
                                        remaining: None,
                                        limit: None,
                                        resets_at_ms: reset_ms,
                                    });
                                } else if let Some(rem_pct) = s.get("percent_remaining").and_then(as_f64) {
                                    let pct = (100.0 - rem_pct as f32).clamp(0.0, 100.0);
                                    usage.windows.push(UsageWindow {
                                        label: lbl.to_owned(),
                                        percent: pct,
                                        limited: pct >= 100.0,
                                        unlimited: false,
                                        remaining: s.get("remaining").and_then(as_f64),
                                        limit: s.get("entitlement").and_then(as_f64),
                                        resets_at_ms: reset_ms,
                                    });
                                }
                            }
                        }
                    }
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("Copilot quota check failed ({e})")),
            }
        }
        "google" | "google-ai-plan" | "gemini" | "google-gemini-cli" => {
            if !cred.is_oauth {
                usage.status = FetchStatus::Unsupported("Unavailable — API keys don't include subscription usage limits.".to_owned());
                return;
            }
            match post_empty_json("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", &[("Authorization", &bearer)]) {
                Ok(d) => {
                    if let Some(buckets) = d.get("buckets").and_then(Value::as_array) {
                        for b in buckets {
                            if let Some(rem) = b.get("remainingFraction").and_then(as_f64) {
                                let pct = ((1.0 - rem) * 100.0).clamp(0.0, 100.0) as f32;
                                let lbl = b.get("modelId").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("Quota");
                                usage.windows.push(UsageWindow {
                                    label: lbl.to_owned(),
                                    percent: pct,
                                    limited: pct >= 100.0,
                                    unlimited: false,
                                    remaining: None,
                                    limit: None,
                                    resets_at_ms: b.get("resetTime").and_then(parse_ts_ms),
                                });
                            }
                        }
                    }
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("Google AI quota check failed ({e})")),
            }
        }
        "openrouter" => {
            if let Ok(d) = get_json("https://openrouter.ai/api/v1/credits", &[("Authorization", &bearer)])
                && let Some(inner) = d.get("data")
                && let (Some(total), Some(used)) = (inner.get("total_credits").and_then(as_f64), inner.get("total_usage").and_then(as_f64))
            {
                usage.credits = Some(CreditBalance {
                    remaining: Some((total - used).max(0.0)),
                    used: Some(used),
                    limit: Some(total),
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
                return;
            }
            match get_json("https://openrouter.ai/api/v1/auth/key", &[("Authorization", &bearer)]) {
                Ok(d) => {
                    if let Some(k) = d.get("data") {
                        usage.credits = Some(CreditBalance {
                            remaining: k.get("limit_remaining").and_then(as_f64),
                            used: k.get("usage").and_then(as_f64),
                            limit: k.get("limit").and_then(as_f64),
                            currency: "USD".to_owned(),
                            unit: None,
                            unlimited: false,
                        });
                    }
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("OpenRouter check failed ({e})")),
            }
        }
        "deepseek" => match get_json("https://api.deepseek.com/user/balance", &[("Authorization", &bearer)]) {
            Ok(d) => {
                if let Some(first) = d.get("balance_infos").and_then(Value::as_array).and_then(|a| a.first()) {
                    usage.credits = Some(CreditBalance {
                        remaining: first.get("total_balance").and_then(as_f64),
                        used: None,
                        limit: None,
                        currency: first.get("currency").and_then(Value::as_str).unwrap_or("USD").to_owned(),
                        unit: None,
                        unlimited: false,
                    });
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("DeepSeek check failed ({e})")),
        },
        "moonshot" | "moonshotai" | "kimi" | "kimi-for-coding" => {
            let res = get_json("https://api.moonshot.ai/v1/users/me/balance", &[("Authorization", &bearer)])
                .or_else(|_| get_json("https://api.moonshot.cn/v1/users/me/balance", &[("Authorization", &bearer)]));
            match res {
                Ok(d) => {
                    usage.credits = Some(CreditBalance {
                        remaining: d.get("data").and_then(|x| x.get("available_balance")).and_then(as_f64),
                        used: None,
                        limit: None,
                        currency: "USD".to_owned(),
                        unit: None,
                        unlimited: false,
                    });
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("Moonshot check failed ({e})")),
            }
        }
        "siliconflow" => match get_json("https://api.siliconflow.cn/v1/user/info", &[("Authorization", &bearer)]) {
            Ok(d) => {
                let inner = d.get("data");
                usage.credits = Some(CreditBalance {
                    remaining: inner.and_then(|x| x.get("totalBalance").or_else(|| x.get("balance"))).and_then(as_f64),
                    used: None,
                    limit: None,
                    currency: "CNY".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("SiliconFlow check failed ({e})")),
        },
        "poe" => match get_json("https://api.poe.com/usage/current_balance", &[("Authorization", &bearer)]) {
            Ok(d) => {
                usage.credits = Some(CreditBalance {
                    remaining: d.get("current_point_balance").and_then(as_f64),
                    used: None,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: Some("pts".to_owned()),
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Poe check failed ({e})")),
        },
        "chutes" => match get_json("https://api.chutes.ai/users/me/quota_usage/me", &[("Authorization", &bearer)]) {
            Ok(d) => {
                let lim = d.get("quota").and_then(as_f64);
                let used = d.get("used").and_then(as_f64).unwrap_or(0.0);
                let pct = lim.filter(|&l| l > 0.0).map_or(0.0, |l| ((used / l) * 100.0).clamp(0.0, 100.0) as f32);
                usage.windows.push(UsageWindow {
                    label: "Daily quota".to_owned(),
                    percent: pct,
                    limited: pct >= 100.0,
                    unlimited: false,
                    remaining: lim.map(|l| (l - used).max(0.0)),
                    limit: lim,
                    resets_at_ms: None,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Chutes check failed ({e})")),
        },
        "zai" | "z-ai" | "zai-coding-plan" | "zhipuai" => match get_json("https://api.z.ai/api/monitor/usage/quota/limit", &[("Authorization", &bearer)]) {
            Ok(d) => {
                if let Some(list) = d.get("data").and_then(|x| x.get("limits")).and_then(Value::as_array) {
                    for item in list {
                        let pct = item.get("percentage").and_then(as_f64).unwrap_or(0.0).clamp(0.0, 100.0) as f32;
                        let lbl = match item.get("type").and_then(Value::as_str) {
                            Some("TOKENS_LIMIT") => "5-hour token quota",
                            Some("TIME_LIMIT") => "MCP quota",
                            Some(other) => other,
                            None => "Quota",
                        };
                        usage.windows.push(UsageWindow {
                            label: lbl.to_owned(),
                            percent: pct,
                            limited: pct >= 100.0,
                            unlimited: false,
                            remaining: None,
                            limit: None,
                            resets_at_ms: item.get("nextResetTime").and_then(parse_ts_ms),
                        });
                    }
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Z.ai check failed ({e})")),
        },
        "minimax" | "minimax-coding-plan" => match get_json("https://www.minimax.io/v1/api/openplatform/coding_plan/remains", &[("Authorization", &bearer)]) {
            Ok(d) => {
                if let Some(list) = d.get("model_remains").and_then(Value::as_array) {
                    for m in list {
                        if let (Some(total), Some(used)) = (m.get("current_interval_total_count").and_then(as_f64), m.get("current_interval_usage_count").and_then(as_f64))
                            && total > 0.0
                        {
                            let pct = ((used / total) * 100.0).clamp(0.0, 100.0) as f32;
                            let lbl = m.get("model_name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("5-hour coding plan");
                            usage.windows.push(UsageWindow {
                                label: lbl.to_owned(),
                                percent: pct,
                                limited: pct >= 100.0,
                                unlimited: false,
                                remaining: Some((total - used).max(0.0)),
                                limit: Some(total),
                                resets_at_ms: None,
                            });
                        }
                    }
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("MiniMax check failed ({e})")),
        },
        "nanogpt" | "nano-gpt" => match post_empty_json("https://nano-gpt.com/api/check-balance", &[("x-api-key", token)]) {
            Ok(d) => {
                usage.credits = Some(CreditBalance {
                    remaining: d.get("usd_balance").or_else(|| d.get("balance")).and_then(as_f64),
                    used: None,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("NanoGPT check failed ({e})")),
        },
        "synthetic" => match get_json("https://api.synthetic.new/v2/quotas", &[("Authorization", &bearer)]) {
            Ok(d) => {
                if let Some(sub) = d.get("subscription") {
                    let lim = sub.get("limit").and_then(as_f64);
                    let used = sub.get("requests").and_then(as_f64).unwrap_or(0.0);
                    let pct = lim.filter(|&l| l > 0.0).map_or(0.0, |l| ((used / l) * 100.0).clamp(0.0, 100.0) as f32);
                    usage.windows.push(UsageWindow {
                        label: "5-hour window".to_owned(),
                        percent: pct,
                        limited: pct >= 100.0,
                        unlimited: false,
                        remaining: lim.map(|l| (l - used).max(0.0)),
                        limit: lim,
                        resets_at_ms: sub.get("renewsAt").and_then(parse_ts_ms),
                    });
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Synthetic check failed ({e})")),
        },
        "vercel" | "ai-gateway" | "gateway" => match get_json("https://ai-gateway.vercel.sh/v1/credits", &[("Authorization", &bearer)]) {
            Ok(d) => {
                usage.credits = Some(CreditBalance {
                    remaining: d.get("balance").and_then(as_f64),
                    used: d.get("total_used").and_then(as_f64),
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Vercel check failed ({e})")),
        },
        "requesty" => match get_json("https://router.requesty.ai/v1/organization/balance", &[("Authorization", &bearer)]) {
            Ok(d) => {
                usage.credits = Some(CreditBalance {
                    remaining: d.get("balance").or_else(|| d.get("credits")).and_then(as_f64),
                    used: None,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Requesty check failed ({e})")),
        },
        "novita" | "novita-ai" => match get_json("https://api.novita.ai/v3/user", &[("Authorization", &bearer)]) {
            Ok(d) => {
                usage.credits = Some(CreditBalance {
                    remaining: d.get("credit_balance").and_then(as_f64).map(|v| v / 10_000.0),
                    used: None,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Novita check failed ({e})")),
        },
        _ => {
            usage.status = FetchStatus::Unsupported("Unavailable — this provider doesn't report usage limits.".to_owned());
        }
    }
}

/// Fetches `{ [provider]: { id: "unique-short-id", usage: { ... } } }` for one OpenCode server.
pub async fn fetch_for_server(srv: &Server, active_dir: Option<&str>) -> UsageSnapshot {
    if let Some(snap) = super::plugin_rpc::try_fetch_via_plugin(srv, active_dir).await {
        return snap;
    }

    let srv_timeout = std::time::Duration::from_secs(6);
    let creds = match srv.call_within("GET", "/api/credential", None, srv_timeout).await {
        Ok(v) => {
            let parsed = parse_credentials(&v);
            if !parsed.is_empty() {
                parsed
            } else {
                srv.call_within("GET", "/api/integration", None, srv_timeout)
                    .await
                    .map(|iv| parse_integrations_fallback(&iv))
                    .unwrap_or_default()
            }
        }
        Err(_) => match srv.call_within("GET", "/api/integration", None, srv_timeout).await {
            Ok(iv) => parse_integrations_fallback(&iv),
            Err(e) => {
                return UsageSnapshot {
                    loading: false,
                    accounts: BTreeMap::new(),
                    tokens: Default::default(),
                    error: Some(format!("Could not reach server ({e})")),
                };
            }
        },
    };

    let limits_path = format!("/api/experimental/usage/limits{}", location_query(active_dir));
    let opencode_limits = srv
        .call_within("GET", &limits_path, None, std::time::Duration::from_secs(15))
        .await;
    let tokens = super::tokens::fetch_token_usage(srv, srv_timeout).await;

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for c in &creds {
        *counts.entry(c.provider.clone()).or_insert(0) += 1;
    }

    let mut prepared: Vec<(String, String, CredRecord, AccountUsage)> = Vec::with_capacity(creds.len());
    for cred in creds {
        let sid = short_id(&cred.id);
        let key = if counts.get(&cred.provider).copied().unwrap_or(0) > 1 {
            format!("{}:{sid}", cred.provider)
        } else {
            cred.provider.clone()
        };
        let (billing, plan_type, plan_price) = default_plan_and_price(&cred.provider, cred.is_oauth);
        let pname = provider_name(&cred.provider);
        let mut usage = AccountUsage {
            provider: cred.provider.clone(),
            provider_name: pname.clone(),
            label: if cred.label.is_empty() { pname } else { cred.label.clone() },
            active: cred.active,
            billing,
            plan_type,
            plan_price,
            status: FetchStatus::Ready,
            windows: Vec::new(),
            credits: None,
        };
        if cred.provider == "opencode" || cred.provider == "opencode-go" {
            apply_opencode_limits(&mut usage, opencode_limits.as_ref().map_err(String::as_str));
        }
        prepared.push((key, sid, cred, usage));
    }

    #[cfg(not(target_arch = "wasm32"))]
    std::thread::scope(|scope| {
        for (_, _, cred, usage) in &mut prepared {
            if cred.provider == "opencode" || cred.provider == "opencode-go" {
                continue;
            }
            let cred_ref: &CredRecord = cred;
            let usage_mut: &mut AccountUsage = usage;
            scope.spawn(move || {
                probe_provider_native(cred_ref, usage_mut);
            });
        }
    });

    let mut accounts = BTreeMap::new();
    for (key, sid, _, usage) in prepared {
        accounts.insert(key, AccountUsageEntry { id: sid, usage });
    }

    UsageSnapshot { loading: false, accounts, tokens, error: None }
}
