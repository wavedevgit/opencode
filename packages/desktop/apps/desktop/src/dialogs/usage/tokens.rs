//! Aggregates session token usage, cache stats, models used, and estimated API pricing (as if
//! paid at standard API rates) from `GET /api/session` + `GET /api/model`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::Duration;

use opencode_feature_settings::pages::usage_tokens::{
    ModelUsageRow, SessionUsageRow, TokenCounts, TokenUsageSummary,
};
use opencode_kit::client::Server;
use serde_json::Value;

/// Per-1M-token API pricing in USD.
#[derive(Clone, Copy, Debug)]
struct Rates {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
}

impl Rates {
    fn estimate(&self, t: &TokenCounts) -> f64 {
        let in_cost = (t.input as f64) * self.input;
        let out_cost = ((t.output.saturating_add(t.reasoning)) as f64) * self.output;
        let cr_cost = (t.cache_read as f64) * self.cache_read;
        let cw_cost = (t.cache_write as f64) * self.cache_write;
        (in_cost + out_cost + cr_cost + cw_cost) / 1_000_000.0
    }
}

fn as_f64(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

/// Parses non-zero API rates from `GET /api/model`.
fn parse_model_rates(v: &Value) -> HashMap<String, Rates> {
    let mut map = HashMap::new();
    let Some(arr) = v.get("data").and_then(Value::as_array).or_else(|| v.as_array()) else {
        return map;
    };
    for m in arr {
        let Some(model_id) = m.get("id").and_then(Value::as_str) else {
            continue;
        };
        let provider = m.get("providerID").and_then(Value::as_str).unwrap_or("");
        let cost = m
            .get("cost")
            .and_then(|c| c.as_array().and_then(|a| a.first()).or(Some(c)));
        let Some(c) = cost.filter(|x| x.is_object()) else {
            continue;
        };
        let input = c.get("input").and_then(as_f64).unwrap_or(0.0);
        let output = c.get("output").and_then(as_f64).unwrap_or(0.0);
        if input <= 0.0 && output <= 0.0 {
            continue;
        }
        let cache = c.get("cache");
        let cache_read = cache
            .and_then(|x| x.get("read"))
            .and_then(as_f64)
            .unwrap_or(input * 0.1);
        let cache_write = cache
            .and_then(|x| x.get("write"))
            .and_then(as_f64)
            .unwrap_or(input * 1.25);
        let rates = Rates { input, output, cache_read, cache_write };
        if !provider.is_empty() {
            map.insert(format!("{}:{model_id}", provider.to_ascii_lowercase()), rates);
        }
        map.entry(model_id.to_ascii_lowercase()).or_insert(rates);
    }
    map
}

/// Standard API pricing fallback (USD per 1M tokens) when a subscription model reports 0 cost.
fn fallback_rates(model_id: &str) -> Rates {
    let m = model_id.to_ascii_lowercase();
    if m.contains("opus-4-5") || m.contains("opus-4.5") || m.contains("opus-4-6") || m.contains("opus-4.6") {
        Rates { input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 }
    } else if m.contains("opus") {
        Rates { input: 15.0, output: 75.0, cache_read: 1.50, cache_write: 18.75 }
    } else if m.contains("sonnet") {
        Rates { input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 }
    } else if m.contains("haiku") {
        Rates { input: 1.0, output: 5.0, cache_read: 0.10, cache_write: 1.25 }
    } else if m.contains("gpt-5") && m.contains("mini") {
        Rates { input: 0.25, output: 2.0, cache_read: 0.025, cache_write: 0.25 }
    } else if m.contains("gpt-5") && m.contains("nano") {
        Rates { input: 0.05, output: 0.40, cache_read: 0.005, cache_write: 0.05 }
    } else if m.contains("gpt-5") || m.contains("gpt-6") || m.contains("codex") {
        Rates { input: 1.25, output: 10.0, cache_read: 0.125, cache_write: 1.25 }
    } else if m.contains("gpt-4o-mini") {
        Rates { input: 0.15, output: 0.60, cache_read: 0.075, cache_write: 0.15 }
    } else if m.contains("gpt-4o") || m.contains("gpt-4.1") {
        Rates { input: 2.0, output: 8.0, cache_read: 0.50, cache_write: 2.0 }
    } else if m.contains("o4-mini") || m.contains("o3-mini") {
        Rates { input: 1.10, output: 4.40, cache_read: 0.275, cache_write: 1.10 }
    } else if m.contains("o3") {
        Rates { input: 2.0, output: 8.0, cache_read: 0.50, cache_write: 2.0 }
    } else if m.contains("gemini") && m.contains("flash") {
        Rates { input: 0.30, output: 2.50, cache_read: 0.075, cache_write: 0.30 }
    } else if m.contains("gemini") {
        Rates { input: 1.25, output: 10.0, cache_read: 0.31, cache_write: 1.25 }
    } else if m.contains("deepseek-r1") || m.contains("reasoner") {
        Rates { input: 0.55, output: 2.19, cache_read: 0.14, cache_write: 0.55 }
    } else if m.contains("deepseek") {
        Rates { input: 0.27, output: 1.10, cache_read: 0.07, cache_write: 0.27 }
    } else if m.contains("kimi") || m.contains("moonshot") {
        Rates { input: 0.60, output: 2.50, cache_read: 0.15, cache_write: 0.60 }
    } else if m.contains("glm") || m.contains("minimax") || m.contains("qwen") {
        Rates { input: 0.50, output: 2.0, cache_read: 0.10, cache_write: 0.50 }
    } else if m.contains("grok") {
        Rates { input: 3.0, output: 15.0, cache_read: 0.75, cache_write: 3.0 }
    } else {
        Rates { input: 1.50, output: 6.0, cache_read: 0.15, cache_write: 1.50 }
    }
}

fn lookup_rates(catalog: &HashMap<String, Rates>, provider: &str, model_id: &str) -> Rates {
    let full = format!("{}:{}", provider.to_ascii_lowercase(), model_id);
    if let Some(&r) = catalog.get(&full) {
        return r;
    }
    if let Some(&r) = catalog.get(&model_id.to_ascii_lowercase()) {
        return r;
    }
    fallback_rates(model_id)
}

fn parse_tokens(v: &Value) -> TokenCounts {
    let Some(tok) = v.get("tokens") else {
        return TokenCounts::default();
    };
    let cache = tok.get("cache");
    TokenCounts {
        input: tok.get("input").and_then(Value::as_u64).unwrap_or(0),
        output: tok.get("output").and_then(Value::as_u64).unwrap_or(0),
        reasoning: tok.get("reasoning").and_then(Value::as_u64).unwrap_or(0),
        cache_read: cache.and_then(|c| c.get("read")).and_then(Value::as_u64).unwrap_or(0),
        cache_write: cache.and_then(|c| c.get("write")).and_then(Value::as_u64).unwrap_or(0),
    }
}

fn sort_harnesses(set: BTreeSet<String>) -> Vec<String> {
    const ORDER: &[&str] = &["OpenCode", "Claude Code", "Codex", "Gemini CLI"];
    let mut out: Vec<String> = set.into_iter().collect();
    out.sort_by(|a, b| {
        let ia = ORDER.iter().position(|&x| x == a).unwrap_or(usize::MAX);
        let ib = ORDER.iter().position(|&x| x == b).unwrap_or(usize::MAX);
        ia.cmp(&ib).then_with(|| a.cmp(b))
    });
    out
}

#[allow(clippy::too_many_arguments)]
fn record_session(
    summary: &mut TokenUsageSummary,
    models_map: &mut BTreeMap<(String, String), ModelUsageRow>,
    harnesses: &mut BTreeSet<String>,
    catalog: &HashMap<String, Rates>,
    id: String,
    title: String,
    harness: String,
    provider: String,
    model_id: String,
    updated: i64,
    tokens: TokenCounts,
    recorded: f64,
) {
    if tokens.total() == 0 && recorded <= 0.0 {
        return;
    }
    let rates = lookup_rates(catalog, &provider, &model_id);
    let est = if recorded > 0.0 {
        recorded.max(rates.estimate(&tokens))
    } else {
        rates.estimate(&tokens)
    };

    summary.total_sessions = summary.total_sessions.saturating_add(1);
    summary.totals.add_assign(&tokens);
    summary.estimated_api_usd += est;
    summary.recorded_cost_usd += recorded;
    harnesses.insert(harness.clone());

    let entry = models_map
        .entry((provider.clone(), model_id.clone()))
        .or_insert_with(|| ModelUsageRow {
            provider: provider.clone(),
            model_id: model_id.clone(),
            sessions: 0,
            tokens: TokenCounts::default(),
            estimated_api_usd: 0.0,
            recorded_cost_usd: 0.0,
        });
    entry.sessions = entry.sessions.saturating_add(1);
    entry.tokens.add_assign(&tokens);
    entry.estimated_api_usd += est;
    entry.recorded_cost_usd += recorded;

    summary.sessions.push(SessionUsageRow {
        id,
        title,
        harness,
        provider,
        model_id,
        updated,
        tokens,
        estimated_api_usd: est,
        recorded_cost_usd: recorded,
    });
}

pub async fn fetch_token_usage(
    srv: &Server,
    timeout: Duration,
    include_other_harnesses: bool,
) -> TokenUsageSummary {
    let catalog = srv
        .call_within("GET", "/api/model", None, timeout)
        .await
        .map(|v| parse_model_rates(&v))
        .unwrap_or_default();

    let mut summary = TokenUsageSummary::default();
    let mut models_map: BTreeMap<(String, String), ModelUsageRow> = BTreeMap::new();
    let mut harnesses: BTreeSet<String> = BTreeSet::new();

    if let Ok(sessions_val) = srv.call_within("GET", "/api/session", None, timeout).await
        && let Some(arr) = sessions_val.get("data").and_then(Value::as_array).or_else(|| sessions_val.as_array())
    {
        for s in arr {
            let tokens = parse_tokens(s);
            let recorded = s.get("cost").and_then(as_f64).unwrap_or(0.0);
            let id = s.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
            let title = s.get("title").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let model = s.get("model");
            let provider = model
                .and_then(|m| m.get("providerID"))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_ascii_lowercase();
            let model_id = model
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned();
            let updated = s
                .get("time")
                .and_then(|t| t.get("updated").or_else(|| t.get("created")))
                .and_then(Value::as_i64)
                .unwrap_or(0);

            record_session(
                &mut summary,
                &mut models_map,
                &mut harnesses,
                &catalog,
                id,
                title,
                "OpenCode".to_owned(),
                provider,
                model_id,
                updated,
                tokens,
                recorded,
            );
        }
    }

    if include_other_harnesses {
        for hs in super::harnesses::scan_local_harnesses() {
            record_session(
                &mut summary,
                &mut models_map,
                &mut harnesses,
                &catalog,
                hs.id,
                hs.title,
                hs.harness,
                hs.provider,
                hs.model_id,
                hs.updated,
                hs.tokens,
                0.0,
            );
        }
    }

    let mut by_model: Vec<ModelUsageRow> = models_map.into_values().collect();
    by_model.sort_by(|a, b| {
        b.estimated_api_usd
            .total_cmp(&a.estimated_api_usd)
            .then_with(|| b.tokens.total().cmp(&a.tokens.total()))
    });
    summary.harnesses = sort_harnesses(harnesses);
    summary.by_model = by_model;
    summary.sessions.sort_by(|a, b| b.updated.cmp(&a.updated));
    summary
}

/// Merges local harness sessions (Claude Code, Codex, Gemini CLI) into an existing
/// `TokenUsageSummary` (e.g. one returned by a remote server or older `opencode-usage` plugin),
/// deduplicating by session ID so local servers never double-count.
pub fn merge_local_harnesses(summary: &mut TokenUsageSummary) {
    let local = super::harnesses::scan_local_harnesses();
    if local.is_empty() {
        return;
    }
    let existing_ids: std::collections::HashSet<String> = summary.sessions.iter().map(|s| s.id.clone()).collect();
    let mut harnesses: BTreeSet<String> = summary.harnesses.iter().cloned().collect();
    let mut models_map: BTreeMap<(String, String), ModelUsageRow> = summary
        .by_model
        .drain(..)
        .map(|row| ((row.provider.clone(), row.model_id.clone()), row))
        .collect();
    let empty_catalog: HashMap<String, Rates> = HashMap::new();
    let mut added = false;

    for hs in local {
        if existing_ids.contains(&hs.id) {
            continue;
        }
        added = true;
        record_session(
            summary,
            &mut models_map,
            &mut harnesses,
            &empty_catalog,
            hs.id,
            hs.title,
            hs.harness,
            hs.provider,
            hs.model_id,
            hs.updated,
            hs.tokens,
            0.0,
        );
    }

    let mut by_model: Vec<ModelUsageRow> = models_map.into_values().collect();
    if added {
        by_model.sort_by(|a, b| {
            b.estimated_api_usd
                .total_cmp(&a.estimated_api_usd)
                .then_with(|| b.tokens.total().cmp(&a.tokens.total()))
        });
        summary.sessions.sort_by(|a, b| b.updated.cmp(&a.updated));
        summary.harnesses = sort_harnesses(harnesses);
    }
    summary.by_model = by_model;
}
