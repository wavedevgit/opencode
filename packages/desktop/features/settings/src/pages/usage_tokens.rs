//! Token Usage tab UI for Settings › Usage and `/usage`: top summary (est. API cost, actual
//! subscription cost paid, total tokens, cache hit), dual-bar chart of token count & est. API
//! cost per model used at the start, stacked token composition, and sessions list.

use std::collections::BTreeMap;

use opencode_ui::palette::{Pal, kit};
use opencode_ui::provider_mark;
use rune::{Color, El, TextStyle, Tx, col, el, icon, row, rule, spacer, text};
use rune_kit::Checkbox;

use super::usage::{AccountUsageEntry, BillingKind};
use super::{BODY, LINE, NAME};

const BADGE_STYLE: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0);
const STAT_VAL: TextStyle = TextStyle::new(18.0, 600.0).lh(22.0);
const NUM: TextStyle = TextStyle::new(13.0, 500.0).lh(16.0);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TokenCounts {
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl TokenCounts {
    pub fn total(&self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.reasoning)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    pub fn add_assign(&mut self, other: &TokenCounts) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
    }

    pub fn cache_hit_percent(&self) -> Option<f32> {
        let denom = self.input.saturating_add(self.cache_read);
        if denom == 0 {
            return None;
        }
        Some(((self.cache_read as f64 / denom as f64) * 100.0).clamp(0.0, 100.0) as f32)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ModelUsageRow {
    pub provider: String,
    pub model_id: String,
    pub sessions: u32,
    pub tokens: TokenCounts,
    pub estimated_api_usd: f64,
    pub recorded_cost_usd: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionUsageRow {
    pub id: String,
    pub title: String,
    pub harness: String,
    pub provider: String,
    pub model_id: String,
    pub updated: i64,
    pub tokens: TokenCounts,
    pub estimated_api_usd: f64,
    pub recorded_cost_usd: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TokenUsageSummary {
    pub total_sessions: u32,
    pub totals: TokenCounts,
    pub estimated_api_usd: f64,
    pub recorded_cost_usd: f64,
    pub harnesses: Vec<String>,
    pub by_model: Vec<ModelUsageRow>,
    pub sessions: Vec<SessionUsageRow>,
}

fn format_money(val: f64) -> String {
    if val > 0.0 && val < 0.01 {
        "<$0.01".to_owned()
    } else {
        format!("${val:.2}")
    }
}

fn format_tokens(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.2}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        format!("{:.2}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

/// Parses an exact monthly dollar price like `"$20/mo"` or `"$19.99/mo"` into `Some(20.0)`.
fn parse_monthly_usd(price: &str) -> Option<f64> {
    let rest = price.trim().strip_prefix('$')?;
    let num_part = rest.strip_suffix("/mo")?;
    let val = num_part.parse::<f64>().ok()?;
    val.is_finite().then_some(val)
}

fn canonical_provider(id: &str) -> &str {
    match id {
        "opencode-go" => "opencode",
        "claude" | "claude-agent" => "anthropic",
        "chatgpt" | "codex" => "openai",
        "copilot" => "github-copilot",
        "google-ai-plan" | "gemini" | "google-gemini-cli" => "google",
        other => other,
    }
}

fn subscription_summary(accounts: &BTreeMap<String, AccountUsageEntry>) -> (f64, u32, BTreeMap<String, String>) {
    let mut total_monthly = 0.0;
    let mut sub_count = 0u32;
    let mut per_provider = BTreeMap::new();
    for entry in accounts.values() {
        let u = &entry.usage;
        if u.billing == BillingKind::Subscription {
            sub_count = sub_count.saturating_add(1);
            if let Some(usd) = parse_monthly_usd(&u.plan_price) {
                total_monthly += usd;
                per_provider.insert(canonical_provider(&u.provider).to_owned(), u.plan_price.clone());
            }
        }
    }
    (total_monthly, sub_count, per_provider)
}

fn stat_block(p: &Pal, key: &str, label: &str, value: String, sub: Option<String>) -> El {
    let mut b = col()
        .key(key.to_owned())
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(3.0)
        .child(text(label).font(BADGE_STYLE).color(p.muted).truncate())
        .child(text(value).font(STAT_VAL).color(p.text).truncate());
    if let Some(s) = sub {
        b = b.child(text(s).font(BADGE_STYLE).color(p.faint).truncate());
    }
    b
}

fn legend_dot(p: &Pal, color: Color, label: String) -> El {
    row()
        .gap(6.0)
        .center_y()
        .child(el().size(8.0, 8.0).radius(4.0).fill(color))
        .child(text(label).font(BADGE_STYLE).color(p.muted))
}

const GRAPH_H: f32 = 152.0;

fn short_model_label(model_id: &str) -> String {
    let base = model_id.rsplit('/').next().unwrap_or(model_id);
    if base.len() <= 14 {
        base.to_owned()
    } else {
        format!("{}…", &base[..13])
    }
}

/// Interactive vertical grouped column graph at the start of Token Usage comparing
/// Est. API cost & Token count for each model used, with hover highlight & tooltips.
fn models_graph_section(
    p: &Pal,
    models: &[ModelUsageRow],
    sub_monthly: f64,
    sub_prices: &BTreeMap<String, String>,
) -> Option<El> {
    if models.is_empty() {
        return None;
    }
    let shown: Vec<&ModelUsageRow> = models.iter().take(10).collect();
    let max_cost = shown
        .iter()
        .map(|m| m.estimated_api_usd)
        .fold(sub_monthly.min(1000.0), f64::max)
        .max(0.01);
    let max_tokens = shown.iter().map(|m| m.tokens.total()).max().unwrap_or(1).max(1);

    let cost_color = p.bg_accent;
    let tok_color = p.v1_icon_warning;

    // Horizontal reference gridlines behind the vertical columns.
    let gridlines = col()
        .w_full()
        .h(GRAPH_H)
        .pin(Some(0.0), Some(0.0), Some(0.0), None)
        .child(rule(0.5, p.border))
        .child(spacer())
        .child(rule(0.5, p.border))
        .child(spacer())
        .child(rule(0.5, p.border))
        .child(spacer())
        .child(rule(0.5, p.border));

    let mut columns = row().w_full().h(GRAPH_H).gap(8.0).items_end();
    let mut x_labels = row().w_full().gap(8.0).pt(6.0);

    for (i, m) in shown.iter().enumerate() {
        let cost_h = ((m.estimated_api_usd / max_cost) as f32 * (GRAPH_H - 12.0)).clamp(3.0, GRAPH_H - 4.0);
        let tok_h = ((m.tokens.total() as f64 / max_tokens as f64) as f32 * (GRAPH_H - 12.0))
            .clamp(3.0, GRAPH_H - 4.0);

        let sub_line = if let Some(sub) = sub_prices.get(canonical_provider(&m.provider)) {
            format!(" · Sub {sub}")
        } else if m.recorded_cost_usd > 0.0 {
            format!(" · Paid {}", format_money(m.recorded_cost_usd))
        } else {
            String::new()
        };
        let mut tooltip = format!(
            "{}\nEst. API: ~{}{}\nTokens: {} ({} in · {} out",
            m.model_id,
            format_money(m.estimated_api_usd),
            sub_line,
            format_tokens(m.tokens.total()),
            format_tokens(m.tokens.input),
            format_tokens(m.tokens.output),
        );
        if m.tokens.reasoning > 0 {
            tooltip.push_str(&format!(" · {} reasoning", format_tokens(m.tokens.reasoning)));
        }
        if m.tokens.cache_read > 0 || m.tokens.cache_write > 0 {
            tooltip.push_str(&format!(
                " · {} cache r/{} w",
                format_tokens(m.tokens.cache_read),
                format_tokens(m.tokens.cache_write)
            ));
        }
        tooltip.push_str(&format!(
            ") · {} {}",
            m.sessions,
            if m.sessions == 1 { "session" } else { "sessions" }
        ));

        let pair = row()
            .gap(4.0)
            .items_end()
            .justify_center()
            .child(el().w(14.0).h(cost_h).radius(3.0).fill(cost_color))
            .child(el().w(14.0).h(tok_h).radius(3.0).fill(tok_color));

        let col_hit = col()
            .key(format!("graph-col-{i}"))
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .h(GRAPH_H)
            .px(4.0)
            .pt(6.0)
            .radius(6.0)
            .hover(p.layer2)
            .help(tooltip)
            .help_above()
            .child(spacer())
            .child(pair);

        columns = columns.child(col_hit);

        let glyph = provider_mark::icon_for(&m.provider, None, Some(&m.model_id))
            .unwrap_or_else(|| provider_mark::mark(&m.provider));
        x_labels = x_labels.child(
            row()
                .key(format!("graph-xlab-{i}"))
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .center()
                .child(icon(glyph, 12.0).color(p.icon))
                .child(text(short_model_label(&m.model_id)).font(BADGE_STYLE).color(p.muted).truncate()),
        );
    }

    let y_left = col()
        .h(GRAPH_H)
        .pr(8.0)
        .items_end()
        .child(text(format_money(max_cost)).font(BADGE_STYLE).color(p.faint))
        .child(spacer())
        .child(text(format_money(max_cost * 0.5)).font(BADGE_STYLE).color(p.faint))
        .child(spacer())
        .child(text("$0").font(BADGE_STYLE).color(p.faint));

    let y_right = col()
        .h(GRAPH_H)
        .pl(8.0)
        .items_start()
        .child(text(format_tokens(max_tokens)).font(BADGE_STYLE).color(p.faint))
        .child(spacer())
        .child(text(format_tokens(max_tokens / 2)).font(BADGE_STYLE).color(p.faint))
        .child(spacer())
        .child(text("0").font(BADGE_STYLE).color(p.faint));

    let plot = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(col().w_full().h(GRAPH_H).child(gridlines).child(columns))
        .child(x_labels);

    let legend = row()
        .gap(14.0)
        .center_y()
        .child(legend_dot(p, cost_color, "Est. API cost".to_owned()))
        .child(legend_dot(p, tok_color, "Tokens".to_owned()));

    Some(
        col()
            .key("token-models-graph")
            .w_full()
            .py(14.0)
            .gap(12.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(text("Usage by model").font(NAME).color(p.text))
                    .child(spacer())
                    .child(legend),
            )
            .child(row().w_full().items_start().child(y_left).child(plot).child(y_right)),
    )
}

/// Detailed per-model breakdown rows underneath the graph.
fn models_list_section(
    p: &Pal,
    models: &[ModelUsageRow],
    sub_prices: &BTreeMap<String, String>,
) -> Option<El> {
    if models.is_empty() {
        return None;
    }
    let mut rows = col().w_full().gap(10.0);
    for (i, m) in models.iter().enumerate() {
        let glyph = provider_mark::icon_for(&m.provider, None, Some(&m.model_id))
            .unwrap_or_else(|| provider_mark::mark(&m.provider));

        let mut right_parts = vec![
            format!("~{} API", format_money(m.estimated_api_usd)),
            format!("{} tokens", format_tokens(m.tokens.total())),
        ];
        if let Some(sub) = sub_prices.get(canonical_provider(&m.provider)) {
            right_parts.push(format!("Sub {sub}"));
        } else if m.recorded_cost_usd > 0.0 {
            right_parts.push(format!("Paid {}", format_money(m.recorded_cost_usd)));
        }

        let mut detail_parts = vec![format!(
            "{} in / {} out",
            format_tokens(m.tokens.input),
            format_tokens(m.tokens.output)
        )];
        if m.tokens.reasoning > 0 {
            detail_parts.push(format!("{} reasoning", format_tokens(m.tokens.reasoning)));
        }
        if m.tokens.cache_read > 0 || m.tokens.cache_write > 0 {
            detail_parts.push(format!(
                "{} cache r / {} w",
                format_tokens(m.tokens.cache_read),
                format_tokens(m.tokens.cache_write)
            ));
        }
        detail_parts.push(format!(
            "{} {}",
            m.sessions,
            if m.sessions == 1 { "session" } else { "sessions" }
        ));

        rows = rows.child(
            col()
                .key(format!("token-model-{i}"))
                .w_full()
                .gap(3.0)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(8.0)
                        .child(icon(glyph, 16.0).color(p.icon))
                        .child(text(m.model_id.clone()).font(LINE).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
                        .child(text(right_parts.join(" · ")).font(NUM).color(p.text)),
                )
                .child(text(detail_parts.join(" · ")).font(BADGE_STYLE).color(p.muted).wrap().w_full()),
        );
    }

    Some(
        col()
            .key("token-models-list")
            .w_full()
            .py(14.0)
            .gap(10.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(text("Models used").font(NAME).color(p.text))
                    .child(spacer())
                    .child(text(format!("{} models", models.len())).font(BADGE_STYLE).color(p.muted)),
            )
            .child(rows),
    )
}

fn composition_chart(p: &Pal, totals: &TokenCounts) -> Option<El> {
    let total = totals.total();
    if total == 0 {
        return None;
    }
    let f = |n: u64| (n as f32 / total as f32).max(0.0);
    let c_in = p.text;
    let c_out = p.v1_icon_warning;
    let c_reason = p.danger;
    let c_cread = p.muted;
    let c_cwrite = p.faint;

    let mut bar = row().w_full().h(10.0).radius(5.0).fill(p.layer3).clip_rounded(5.0);
    for (n, color) in [
        (totals.input, c_in),
        (totals.output, c_out),
        (totals.reasoning, c_reason),
        (totals.cache_read, c_cread),
        (totals.cache_write, c_cwrite),
    ] {
        if n > 0 {
            bar = bar.child(el().h(10.0).grow(f(n)).fill(color));
        }
    }

    let mut legend = row().w_full().gap(14.0).wrap();
    legend = legend
        .child(legend_dot(p, c_in, format!("Input: {}", format_tokens(totals.input))))
        .child(legend_dot(p, c_out, format!("Output: {}", format_tokens(totals.output))));
    if totals.reasoning > 0 {
        legend = legend.child(legend_dot(p, c_reason, format!("Reasoning: {}", format_tokens(totals.reasoning))));
    }
    legend = legend
        .child(legend_dot(p, c_cread, format!("Cache read: {}", format_tokens(totals.cache_read))))
        .child(legend_dot(p, c_cwrite, format!("Cache write: {}", format_tokens(totals.cache_write))));

    Some(
        col()
            .key("token-composition-chart")
            .w_full()
            .py(14.0)
            .gap(10.0)
            .child(text("Token breakdown").font(NAME).color(p.text))
            .child(bar)
            .child(legend),
    )
}

fn sessions_section(p: &Pal, sessions: &[SessionUsageRow]) -> Option<El> {
    if sessions.is_empty() {
        return None;
    }
    let mut list = col().w_full().gap(10.0);
    for (i, s) in sessions.iter().take(25).enumerate() {
        let glyph = provider_mark::icon_for(&s.provider, None, Some(&s.model_id))
            .unwrap_or_else(|| provider_mark::mark(&s.provider));
        let title = if s.title.is_empty() { "Untitled session" } else { s.title.as_str() };

        let mut meta = Vec::with_capacity(5);
        if !s.harness.is_empty() {
            meta.push(s.harness.clone());
        }
        meta.push(s.model_id.clone());
        meta.push(format!("{} in / {} out", format_tokens(s.tokens.input), format_tokens(s.tokens.output)));
        if s.tokens.reasoning > 0 {
            meta.push(format!("{} reasoning", format_tokens(s.tokens.reasoning)));
        }
        if s.tokens.cache_read > 0 || s.tokens.cache_write > 0 {
            meta.push(format!("{} cache", format_tokens(s.tokens.cache_read + s.tokens.cache_write)));
        }

        let price = if s.estimated_api_usd > 0.0 {
            format!("~{}", format_money(s.estimated_api_usd))
        } else {
            format_tokens(s.tokens.total())
        };

        list = list.child(
            row()
                .key(format!("token-session-{i}"))
                .w_full()
                .center_y()
                .gap(10.0)
                .child(icon(glyph, 16.0).color(p.icon))
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(title.to_owned()).font(LINE).color(p.text).truncate())
                        .child(text(meta.join(" · ")).font(BADGE_STYLE).color(p.muted).truncate()),
                )
                .child(text(price).font(NUM).color(p.text)),
        );
    }

    Some(
        col()
            .key("token-sessions-section")
            .w_full()
            .py(14.0)
            .gap(12.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(text("Sessions").font(NAME).color(p.text))
                    .child(spacer())
                    .child(text(format!("{} total", sessions.len())).font(BADGE_STYLE).color(p.muted)),
            )
            .child(list),
    )
}

fn harness_pill(p: &Pal, label: &str) -> El {
    row()
        .px(7.0)
        .py(2.0)
        .radius(999.0)
        .fill(p.layer2)
        .child(text(label.to_owned()).font(BADGE_STYLE).color(p.muted))
}

fn harness_controls_bar<H: 'static>(
    p: &Pal,
    harnesses: &[String],
    include_other_harnesses: bool,
    loading: bool,
    on_toggle_harnesses: fn(&mut H, bool, &mut Tx),
) -> El {
    let next = !include_other_harnesses;
    let toggle = Checkbox::new(include_other_harnesses)
        .label("Include other harnesses")
        .disabled(loading)
        .on_toggle_tx(move |s: &mut H, tx: &mut Tx| on_toggle_harnesses(s, next, tx))
        .build(&kit(p))
        .key("token-usage-other-harnesses")
        .help("Also read local Claude Code, Codex, and Gemini CLI session files.".to_owned());

    let mut pills = row().gap(6.0).center_y().wrap();
    for h in harnesses {
        pills = pills.child(harness_pill(p, h));
    }

    row()
        .key("token-usage-harness-bar")
        .w_full()
        .py(8.0)
        .gap(10.0)
        .center_y()
        .child(toggle)
        .child(spacer())
        .child(pills)
}

fn connected_account_spend_section(
    p: &Pal,
    accounts: &BTreeMap<String, AccountUsageEntry>,
) -> Option<El> {
    let mut total_usd = 0.0;
    let mut parts: Vec<String> = Vec::new();
    for entry in accounts.values() {
        let u = &entry.usage;
        if let Some(usd) = u.lifetime_usd.filter(|&v| v > 0.0) {
            total_usd += usd;
            let detail = u
                .lifetime_label
                .clone()
                .unwrap_or_else(|| format!("{} lifetime", format_money(usd)));
            parts.push(format!("{}: {detail}", u.provider_name));
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(
        col()
            .key("token-account-spend")
            .w_full()
            .py(12.0)
            .gap(4.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(text("Connected account spend").font(NAME).color(p.text))
                    .child(spacer())
                    .child(text(format_money(total_usd)).font(NUM).color(p.text)),
            )
            .child(text(parts.join(" · ")).font(BADGE_STYLE).color(p.muted).wrap().w_full()),
    )
}

/// Renders the Token Usage tab content.
pub fn render<H: 'static>(
    p: &Pal,
    summary: &TokenUsageSummary,
    accounts: &BTreeMap<String, AccountUsageEntry>,
    loading: bool,
    include_other_harnesses: bool,
    on_toggle_harnesses: fn(&mut H, bool, &mut Tx),
) -> El {
    let (sub_monthly, sub_count, sub_prices) = subscription_summary(accounts);
    let harness_bar = harness_controls_bar(p, &summary.harnesses, include_other_harnesses, loading, on_toggle_harnesses);

    if summary.total_sessions == 0 && summary.totals.total() == 0 {
        let (title, body) = if loading {
            ("Loading token usage…", "Reading session usage data from the server.")
        } else {
            ("No token usage yet", "Start a session to see token counts, cache stats, and estimated API cost here.")
        };
        let mut empty = col()
            .key("token-usage-empty")
            .w_full()
            .child(harness_bar)
            .child(rule(0.5, p.border))
            .child(
                col()
                    .w_full()
                    .py(16.0)
                    .gap(6.0)
                    .child(text(title).font(NAME).color(p.text))
                    .child(text(body).font(BODY).color(p.muted).wrap().w_full()),
            );
        if let Some(spend) = connected_account_spend_section(p, accounts) {
            empty = empty.child(rule(0.5, p.border)).child(spend);
        }
        return empty;
    }

    let actual_paid_val = if sub_monthly > 0.0 {
        format!("{}/mo", format_money(sub_monthly))
    } else if summary.recorded_cost_usd > 0.0 {
        format_money(summary.recorded_cost_usd)
    } else {
        "$0.00".to_owned()
    };
    let actual_paid_sub = if sub_monthly > 0.0 && summary.estimated_api_usd > sub_monthly {
        Some(format!("Saved ~{}", format_money(summary.estimated_api_usd - sub_monthly)))
    } else if sub_count > 0 {
        Some(format!("{sub_count} {}", if sub_count == 1 { "subscription" } else { "subscriptions" }))
    } else {
        None
    };

    let cache_str = summary
        .totals
        .cache_hit_percent()
        .map_or_else(|| "—".to_owned(), |pct| format!("{}%", pct.round() as i32));

    let stats = row()
        .key("token-usage-stats")
        .w_full()
        .py(14.0)
        .gap(16.0)
        .child(stat_block(
            p,
            "stat-est-api",
            "Est. API cost",
            format_money(summary.estimated_api_usd),
            Some(format!("{} sessions", summary.total_sessions)),
        ))
        .child(stat_block(
            p,
            "stat-sub-paid",
            "Subscription paid",
            actual_paid_val,
            actual_paid_sub,
        ))
        .child(stat_block(
            p,
            "stat-total-tokens",
            "Total tokens",
            format_tokens(summary.totals.total()),
            Some(format!(
                "{} in · {} out",
                format_tokens(summary.totals.input),
                format_tokens(summary.totals.output)
            )),
        ))
        .child(stat_block(
            p,
            "stat-cache",
            "Cache hit",
            cache_str,
            Some(format!("{} read", format_tokens(summary.totals.cache_read))),
        ));

    let mut out = col()
        .key("token-usage-stack")
        .w_full()
        .child(harness_bar)
        .child(rule(0.5, p.border))
        .child(stats);
    if let Some(spend) = connected_account_spend_section(p, accounts) {
        out = out.child(rule(0.5, p.border)).child(spend);
    }
    if let Some(graph) = models_graph_section(p, &summary.by_model, sub_monthly, &sub_prices) {
        out = out.child(rule(0.5, p.border)).child(graph);
    }
    if let Some(models) = models_list_section(p, &summary.by_model, &sub_prices) {
        out = out.child(rule(0.5, p.border)).child(models);
    }
    if let Some(comp) = composition_chart(p, &summary.totals) {
        out = out.child(rule(0.5, p.border)).child(comp);
    }
    if let Some(sessions) = sessions_section(p, &summary.sessions) {
        out = out.child(rule(0.5, p.border)).child(sessions);
    }
    out
}
