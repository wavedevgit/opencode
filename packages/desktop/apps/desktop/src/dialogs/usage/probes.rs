//! Native read-only HTTP quota, balance, and lifetime-spend probes for connected OpenCode
//! accounts (`net-trust`). Only invoked for credentials present in OpenCode's connected accounts.

use std::sync::OnceLock;
use std::time::Duration;

use opencode_feature_settings::pages::usage::{
    AccountUsage, CreditBalance, FetchStatus, UsageWindow,
};
use serde_json::Value;

use super::fetch::{CredRecord, as_f64, decode_jwt_payload, parse_ts_ms, refine_plan_price};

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

fn format_usd(val: f64) -> String {
    if val > 0.0 && val < 0.01 {
        "<$0.01".to_owned()
    } else {
        format!("${val:.2}")
    }
}

pub(super) fn format_lifetime_label(lifetime_usd: f64, monthly_usd: Option<f64>) -> String {
    if let Some(m) = monthly_usd.filter(|&v| v.is_finite() && v > 0.0) {
        format!("{} this month · {} lifetime", format_usd(m), format_usd(lifetime_usd))
    } else {
        format!("{} lifetime", format_usd(lifetime_usd))
    }
}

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

fn probe_openai_oauth(cred: &CredRecord, initial_token: &str, usage: &mut AccountUsage) {
    let now = super::now_ms();
    let mut token = initial_token.to_owned();

    if cred.expires > 0
        && cred.expires <= now + 30_000
        && let (Some(ref_tok), Some(cid)) = (cred.refresh.as_deref(), cred.client_id.as_deref())
        && let Some(fresh) = refresh_chatgpt_token(ref_tok, cid)
    {
        token = fresh;
    }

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

pub(super) fn probe_provider_native(cred: &CredRecord, usage: &mut AccountUsage) {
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
                        let used = ex.get("used_credits").and_then(as_f64);
                        usage.credits = Some(CreditBalance {
                            remaining: None,
                            used,
                            limit: ex.get("monthly_limit").and_then(as_f64),
                            currency: "USD".to_owned(),
                            unit: None,
                            unlimited: false,
                        });
                        if let Some(u) = used.filter(|&v| v > 0.0) {
                            usage.lifetime_usd = Some(u);
                            usage.lifetime_label = Some(format!("{} extra usage this month", format_usd(u)));
                        }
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
                usage.lifetime_usd = Some(used);
                usage.lifetime_label = Some(format_lifetime_label(used, None));
                usage.status = FetchStatus::Ready;
                return;
            }
            match get_json("https://openrouter.ai/api/v1/auth/key", &[("Authorization", &bearer)]) {
                Ok(d) => {
                    if let Some(k) = d.get("data") {
                        let used = k.get("usage").and_then(as_f64);
                        let monthly = k.get("usage_monthly").and_then(as_f64);
                        usage.credits = Some(CreditBalance {
                            remaining: k.get("limit_remaining").and_then(as_f64),
                            used,
                            limit: k.get("limit").and_then(as_f64),
                            currency: "USD".to_owned(),
                            unit: None,
                            unlimited: false,
                        });
                        if let Some(u) = used.filter(|&v| v >= 0.0) {
                            usage.lifetime_usd = Some(u);
                            usage.lifetime_label = Some(format_lifetime_label(u, monthly));
                        }
                    }
                    usage.status = FetchStatus::Ready;
                }
                Err(e) => usage.status = FetchStatus::Error(format!("OpenRouter check failed ({e})")),
            }
        }
        "deepseek" => match get_json("https://api.deepseek.com/user/balance", &[("Authorization", &bearer)]) {
            Ok(d) => {
                if let Some(first) = d.get("balance_infos").and_then(Value::as_array).and_then(|a| a.first()) {
                    let currency = first.get("currency").and_then(Value::as_str).unwrap_or("USD").to_owned();
                    let used = first.get("total_usage").or_else(|| first.get("used_balance")).and_then(as_f64);
                    usage.credits = Some(CreditBalance {
                        remaining: first.get("total_balance").and_then(as_f64),
                        used,
                        limit: None,
                        currency: currency.clone(),
                        unit: None,
                        unlimited: false,
                    });
                    if let Some(u) = used.filter(|&v| v >= 0.0 && currency.eq_ignore_ascii_case("USD")) {
                        usage.lifetime_usd = Some(u);
                        usage.lifetime_label = Some(format_lifetime_label(u, None));
                    }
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
                let total_used = d.get("total_used").and_then(as_f64);
                usage.credits = Some(CreditBalance {
                    remaining: d.get("balance").and_then(as_f64),
                    used: total_used,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                if let Some(u) = total_used.filter(|&v| v >= 0.0) {
                    usage.lifetime_usd = Some(u);
                    usage.lifetime_label = Some(format_lifetime_label(u, None));
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Vercel check failed ({e})")),
        },
        "requesty" => match get_json("https://router.requesty.ai/v1/organization/balance", &[("Authorization", &bearer)]) {
            Ok(d) => {
                let total_used = d.get("total_used").or_else(|| d.get("spent")).and_then(as_f64);
                usage.credits = Some(CreditBalance {
                    remaining: d.get("balance").or_else(|| d.get("credits")).and_then(as_f64),
                    used: total_used,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                if let Some(u) = total_used.filter(|&v| v >= 0.0) {
                    usage.lifetime_usd = Some(u);
                    usage.lifetime_label = Some(format_lifetime_label(u, None));
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Requesty check failed ({e})")),
        },
        "novita" | "novita-ai" => match get_json("https://api.novita.ai/v3/user", &[("Authorization", &bearer)]) {
            Ok(d) => {
                let used = d
                    .get("credit_used")
                    .and_then(as_f64)
                    .map(|v| v / 10_000.0)
                    .or_else(|| d.get("total_spent").and_then(as_f64));
                usage.credits = Some(CreditBalance {
                    remaining: d.get("credit_balance").and_then(as_f64).map(|v| v / 10_000.0),
                    used,
                    limit: None,
                    currency: "USD".to_owned(),
                    unit: None,
                    unlimited: false,
                });
                if let Some(u) = used.filter(|&v| v >= 0.0) {
                    usage.lifetime_usd = Some(u);
                    usage.lifetime_label = Some(format_lifetime_label(u, None));
                }
                usage.status = FetchStatus::Ready;
            }
            Err(e) => usage.status = FetchStatus::Error(format!("Novita check failed ({e})")),
        },
        _ => {
            usage.status = FetchStatus::Unsupported("Unavailable — this provider doesn't report usage limits.".to_owned());
        }
    }
}
