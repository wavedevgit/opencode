//! Zero-token multi-provider account usage fetcher (OpenCode Server API + `probes`).
//!
//! Reads connected accounts from `GET /api/credential` (falling back to `GET /api/integration`)
//! and queries ONLY read-only 5-hour / weekly / monthly quota and balance endpoints for accounts
//! connected to OpenCode — never sends inference requests and never exposes an AI tool.

use std::collections::BTreeMap;

use opencode_feature_settings::pages::usage::{
    AccountUsage, AccountUsageEntry, BillingKind, CreditBalance, FetchStatus, UsageSnapshot,
    UsageWindow,
};
use opencode_kit::client::Server;
use opencode_kit::integration::location_query;
use serde_json::Value;

/// Deterministic 8-char short ID derived from a credential ID (FNV-1a 32-bit hex).
fn short_id(raw: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for b in raw.as_bytes() {
        h ^= u32::from(*b);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

pub(super) fn as_f64(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

pub(super) fn parse_ts_ms(v: &Value) -> Option<i64> {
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
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn decode_jwt_payload(jwt: &str) -> Option<Value> {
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
        "zai" | "z-ai" | "zai-coding-plan" | "zhipuai" => {
            (BillingKind::Subscription, "GLM Coding Plan".to_owned(), "$3/mo".to_owned())
        }
        "minimax" | "minimax-coding-plan" => {
            (BillingKind::Subscription, "MiniMax Coding".to_owned(), "$10/mo".to_owned())
        }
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

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn refine_plan_price(provider: &str, raw_plan: &str) -> (String, String) {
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

pub(super) struct CredRecord {
    pub(super) id: String,
    pub(super) provider: String,
    pub(super) label: String,
    pub(super) active: bool,
    pub(super) is_oauth: bool,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) token: Option<String>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) refresh: Option<String>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) expires: i64,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) client_id: Option<String>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) account_id: Option<String>,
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
            #[cfg(not(target_arch = "wasm32"))]
            let token = match kind {
                "oauth" => val.and_then(|x| x.get("access")).and_then(Value::as_str).map(str::to_owned),
                "key" => val.and_then(|x| x.get("key")).and_then(Value::as_str).map(str::to_owned),
                _ => None,
            };
            #[cfg(not(target_arch = "wasm32"))]
            let refresh = val.and_then(|x| x.get("refresh")).and_then(Value::as_str).map(str::to_owned);
            #[cfg(not(target_arch = "wasm32"))]
            let expires = val.and_then(|x| x.get("expires")).and_then(Value::as_i64).unwrap_or(0);
            #[cfg(not(target_arch = "wasm32"))]
            let meta = val.and_then(|x| x.get("metadata"));
            #[cfg(not(target_arch = "wasm32"))]
            let client_id = meta
                .and_then(|m| m.get("clientID").or_else(|| m.get("client_id")))
                .and_then(Value::as_str)
                .map(str::to_owned);
            #[cfg(not(target_arch = "wasm32"))]
            let account_id = meta
                .and_then(|m| {
                    m.get("accountId")
                        .or_else(|| m.get("account_id"))
                        .or_else(|| m.get("chatgpt_account_id"))
                })
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(CredRecord {
                id,
                provider,
                label,
                active,
                is_oauth,
                #[cfg(not(target_arch = "wasm32"))]
                token,
                #[cfg(not(target_arch = "wasm32"))]
                refresh,
                #[cfg(not(target_arch = "wasm32"))]
                expires,
                #[cfg(not(target_arch = "wasm32"))]
                client_id,
                #[cfg(not(target_arch = "wasm32"))]
                account_id,
            })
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
                #[cfg(not(target_arch = "wasm32"))]
                token: None,
                #[cfg(not(target_arch = "wasm32"))]
                refresh: None,
                #[cfg(not(target_arch = "wasm32"))]
                expires: 0,
                #[cfg(not(target_arch = "wasm32"))]
                client_id: None,
                #[cfg(not(target_arch = "wasm32"))]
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
        if total_spent > 0.0 {
            usage.lifetime_usd = Some(total_spent);
            usage.lifetime_label = Some(format!("${total_spent:.2} spent"));
        }
    }
    usage.status = FetchStatus::Ready;
}

/// Fetches `{ [provider]: { id: "unique-short-id", usage: { ... } } }` for one OpenCode server.
pub async fn fetch_for_server(
    srv: &Server,
    is_local: bool,
    active_dir: Option<&str>,
    include_other_harnesses: bool,
    refresh_agents: bool,
) -> UsageSnapshot {
    if let Some(mut snap) = super::plugin_rpc::try_fetch_via_plugin(srv, active_dir, include_other_harnesses, refresh_agents).await {
        if is_local && include_other_harnesses {
            super::tokens::merge_local_harnesses(&mut snap.tokens);
        }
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
    let tokens = super::tokens::fetch_token_usage(srv, srv_timeout, is_local && include_other_harnesses).await;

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
            lifetime_usd: None,
            lifetime_label: None,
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
                super::probes::probe_provider_native(cred_ref, usage_mut);
            });
        }
    });

    let mut accounts = BTreeMap::new();
    for (key, sid, _, usage) in prepared {
        accounts.insert(key, AccountUsageEntry { id: sid, usage });
    }

    UsageSnapshot { loading: false, accounts, tokens, error: None }
}
