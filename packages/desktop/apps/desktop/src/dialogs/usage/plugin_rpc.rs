//! Client for the standalone `opencode-usage` OpenCode server plugin (`POST /api/rpc/usage/snapshot`).
//!
//! When the plugin is active on a connected server, Desktop fetches multi-provider quotas,
//! balances, and session token analytics directly from that server so remote servers work
//! natively. If the plugin is not installed or unavailable, returns `None` so the caller
//! falls back to the built-in Rust fetcher.

use std::collections::BTreeMap;
use std::time::Duration;

use opencode_feature_settings::pages::usage::{
    AccountUsage, AccountUsageEntry, BillingKind, CreditBalance, FetchStatus, UsageSnapshot,
    UsageWindow,
};
use opencode_feature_settings::pages::usage_tokens::{
    ModelUsageRow, SessionUsageRow, TokenCounts, TokenUsageSummary,
};
use opencode_kit::client::Server;
use serde_json::{Value, json};

const RPC_SNAPSHOT_PATH: &str = "/api/rpc/usage/snapshot";
const RPC_TIMEOUT: Duration = Duration::from_secs(18);

fn as_f64(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

fn as_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
        .or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
        .unwrap_or(0)
}

fn as_i64(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
}

fn parse_billing(s: Option<&str>) -> BillingKind {
    match s.unwrap_or("") {
        "subscription" | "Subscription" => BillingKind::Subscription,
        "top_up" | "topUp" | "TopUp" => BillingKind::TopUp,
        _ => BillingKind::Connected,
    }
}

fn parse_status(v: Option<&Value>) -> FetchStatus {
    let Some(obj) = v.and_then(Value::as_object) else {
        return FetchStatus::Ready;
    };
    match obj.get("kind").and_then(Value::as_str).unwrap_or("ready") {
        "unsupported" => FetchStatus::Unsupported(
            obj.get("reason")
                .and_then(Value::as_str)
                .unwrap_or("Unavailable.")
                .to_owned(),
        ),
        "error" => FetchStatus::Error(
            obj.get("message")
                .and_then(Value::as_str)
                .unwrap_or("Usage check failed.")
                .to_owned(),
        ),
        _ => FetchStatus::Ready,
    }
}

fn parse_window(v: &Value) -> Option<UsageWindow> {
    let obj = v.as_object()?;
    let label = obj.get("label").and_then(Value::as_str)?.to_owned();
    let percent = (obj.get("percent").and_then(as_f64).unwrap_or(0.0) as f32).clamp(0.0, 100.0);
    Some(UsageWindow {
        label,
        percent,
        limited: obj.get("limited").and_then(Value::as_bool).unwrap_or(false),
        unlimited: obj.get("unlimited").and_then(Value::as_bool).unwrap_or(false),
        remaining: obj.get("remaining").and_then(as_f64),
        limit: obj.get("limit").and_then(as_f64),
        resets_at_ms: obj
            .get("resetsAtMs")
            .or_else(|| obj.get("resets_at_ms"))
            .and_then(as_i64),
    })
}

fn parse_credits(v: Option<&Value>) -> Option<CreditBalance> {
    let obj = v?.as_object()?;
    Some(CreditBalance {
        remaining: obj.get("remaining").and_then(as_f64),
        used: obj.get("used").and_then(as_f64),
        limit: obj.get("limit").and_then(as_f64),
        currency: obj.get("currency").and_then(Value::as_str).unwrap_or("USD").to_owned(),
        unit: obj.get("unit").and_then(Value::as_str).map(str::to_owned),
        unlimited: obj.get("unlimited").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn parse_account_entry(v: &Value) -> Option<AccountUsageEntry> {
    let obj = v.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?.to_owned();
    let u = obj.get("usage")?.as_object()?;
    let provider = u.get("provider").and_then(Value::as_str)?.to_owned();
    let provider_name = u
        .get("providerName")
        .or_else(|| u.get("provider_name"))
        .and_then(Value::as_str)
        .unwrap_or(&provider)
        .to_owned();
    let label = u.get("label").and_then(Value::as_str).unwrap_or(&provider_name).to_owned();
    let windows = u
        .get("windows")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_window).collect())
        .unwrap_or_default();

    Some(AccountUsageEntry {
        id,
        usage: AccountUsage {
            provider,
            provider_name,
            label,
            active: u.get("active").and_then(Value::as_bool).unwrap_or(false),
            billing: parse_billing(u.get("billing").and_then(Value::as_str)),
            plan_type: u
                .get("planType")
                .or_else(|| u.get("plan_type"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            plan_price: u
                .get("planPrice")
                .or_else(|| u.get("plan_price"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            status: parse_status(u.get("status")),
            windows,
            credits: parse_credits(u.get("credits")),
            lifetime_usd: u
                .get("lifetimeUsd")
                .or_else(|| u.get("lifetime_usd"))
                .and_then(as_f64),
            lifetime_label: u
                .get("lifetimeLabel")
                .or_else(|| u.get("lifetime_label"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        },
    })
}

fn parse_token_counts(v: Option<&Value>) -> TokenCounts {
    let Some(obj) = v.and_then(Value::as_object) else {
        return TokenCounts::default();
    };
    TokenCounts {
        input: obj.get("input").map_or(0, as_u64),
        output: obj.get("output").map_or(0, as_u64),
        reasoning: obj.get("reasoning").map_or(0, as_u64),
        cache_read: obj
            .get("cacheRead")
            .or_else(|| obj.get("cache_read"))
            .map_or(0, as_u64),
        cache_write: obj
            .get("cacheWrite")
            .or_else(|| obj.get("cache_write"))
            .map_or(0, as_u64),
    }
}

fn parse_tokens(v: Option<&Value>) -> TokenUsageSummary {
    let Some(obj) = v.and_then(Value::as_object) else {
        return TokenUsageSummary::default();
    };
    let by_model = obj
        .get("byModel")
        .or_else(|| obj.get("by_model"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let row = item.as_object()?;
                    Some(ModelUsageRow {
                        provider: row.get("provider").and_then(Value::as_str).unwrap_or("unknown").to_owned(),
                        model_id: row
                            .get("modelId")
                            .or_else(|| row.get("model_id"))
                            .and_then(Value::as_str)
                            .unwrap_or("unknown")
                            .to_owned(),
                        sessions: row.get("sessions").map_or(0, as_u64) as u32,
                        tokens: parse_token_counts(row.get("tokens")),
                        estimated_api_usd: row
                            .get("estimatedApiUsd")
                            .or_else(|| row.get("estimated_api_usd"))
                            .and_then(as_f64)
                            .unwrap_or(0.0),
                        recorded_cost_usd: row
                            .get("recordedCostUsd")
                            .or_else(|| row.get("recorded_cost_usd"))
                            .and_then(as_f64)
                            .unwrap_or(0.0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let sessions = obj
        .get("sessions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let row = item.as_object()?;
                    Some(SessionUsageRow {
                        id: row.get("id").and_then(Value::as_str).unwrap_or("").to_owned(),
                        title: row.get("title").and_then(Value::as_str).unwrap_or("").to_owned(),
                        harness: row
                            .get("harness")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("OpenCode")
                            .to_owned(),
                        provider: row.get("provider").and_then(Value::as_str).unwrap_or("unknown").to_owned(),
                        model_id: row
                            .get("modelId")
                            .or_else(|| row.get("model_id"))
                            .and_then(Value::as_str)
                            .unwrap_or("unknown")
                            .to_owned(),
                        updated: row.get("updated").and_then(as_i64).unwrap_or(0),
                        tokens: parse_token_counts(row.get("tokens")),
                        estimated_api_usd: row
                            .get("estimatedApiUsd")
                            .or_else(|| row.get("estimated_api_usd"))
                            .and_then(as_f64)
                            .unwrap_or(0.0),
                        recorded_cost_usd: row
                            .get("recordedCostUsd")
                            .or_else(|| row.get("recorded_cost_usd"))
                            .and_then(as_f64)
                            .unwrap_or(0.0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let total_sessions = obj
        .get("totalSessions")
        .or_else(|| obj.get("total_sessions"))
        .map_or(0, as_u64) as u32;
    let harnesses: Vec<String> = obj
        .get("harnesses")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_else(|| {
            if total_sessions > 0 {
                vec!["OpenCode".to_owned()]
            } else {
                Vec::new()
            }
        });

    TokenUsageSummary {
        total_sessions,
        totals: parse_token_counts(obj.get("totals")),
        estimated_api_usd: obj
            .get("estimatedApiUsd")
            .or_else(|| obj.get("estimated_api_usd"))
            .and_then(as_f64)
            .unwrap_or(0.0),
        recorded_cost_usd: obj
            .get("recordedCostUsd")
            .or_else(|| obj.get("recorded_cost_usd"))
            .and_then(as_f64)
            .unwrap_or(0.0),
        harnesses,
        by_model,
        sessions,
    }
}

fn parse_snapshot(raw: &Value) -> Option<UsageSnapshot> {
    let payload = raw.get("output").unwrap_or(raw);
    let accounts_obj = payload.get("accounts")?.as_object()?;
    let mut accounts = BTreeMap::new();
    for (key, val) in accounts_obj {
        if let Some(entry) = parse_account_entry(val) {
            accounts.insert(key.clone(), entry);
        }
    }
    let tokens = parse_tokens(payload.get("tokens"));
    Some(UsageSnapshot { loading: false, accounts, tokens, error: None })
}

/// Attempts to fetch usage from the server's `opencode-usage` plugin RPC (`POST /api/rpc/usage/snapshot`).
/// Returns `None` if the plugin is not installed/loaded or returns an unexpected response.
pub async fn try_fetch_via_plugin(
    srv: &Server,
    active_dir: Option<&str>,
    include_other_harnesses: bool,
    refresh_agents: bool,
) -> Option<UsageSnapshot> {
    let mut input = serde_json::Map::new();
    input.insert("includeTokens".to_owned(), Value::Bool(true));
    input.insert("includeOtherHarnesses".to_owned(), Value::Bool(include_other_harnesses));
    input.insert("refreshAgents".to_owned(), Value::Bool(refresh_agents));
    if let Some(dir) = active_dir.filter(|d| !d.is_empty()) {
        input.insert("directory".to_owned(), Value::String(dir.to_owned()));
    }
    let body = json!({ "input": Value::Object(input) });
    let request = |dir| srv.plugin_request("POST", RPC_SNAPSHOT_PATH, Some(body.clone()), dir, &[], Some(RPC_TIMEOUT));
    let (status, json_body, _text) = match request(active_dir).await.ok()? {
        // The project open here may not exist on that server.
        (404, _, text) if active_dir.is_some() && text.contains("LocationNotFoundError") => request(None).await.ok()?,
        reply => reply,
    };
    if !(200..300).contains(&status) {
        return None;
    }
    parse_snapshot(json_body.as_ref()?)
}
