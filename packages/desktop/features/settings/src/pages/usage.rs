//! Settings › Usage & shared native Usage UI: per-server connected account 5-hour / weekly /
//! monthly quota windows, visual bar chart, real provider icons, exact plan type & price, and
//! `{ [provider]: { id, usage } }` entries.

use std::collections::BTreeMap;

use opencode_kit::servers::ServerKey;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::PopupHost;
use opencode_ui::provider_mark;
use opencode_ui::widgets;
use rune::{Color, El, TextStyle, Tx, col, el, icon, row, rule, spacer, text};
use rune_kit::{ButtonVariant, ControlSize};

use super::usage_tokens::TokenUsageSummary;
use super::{BODY, LINE, NAME, header_with, page_with, servers};
use crate::host::SettingsHost;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum UsageTab {
    #[default]
    Quotas,
    Tokens,
}

const BADGE_STYLE: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0);
const NUM: TextStyle = TextStyle::new(13.0, 500.0).lh(16.0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BillingKind {
    Subscription,
    TopUp,
    Connected,
}

#[derive(Clone, Debug, PartialEq)]
pub struct UsageWindow {
    pub label: String,
    pub percent: f32,
    pub limited: bool,
    pub unlimited: bool,
    pub remaining: Option<f64>,
    pub limit: Option<f64>,
    pub resets_at_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CreditBalance {
    pub remaining: Option<f64>,
    pub used: Option<f64>,
    pub limit: Option<f64>,
    pub currency: String,
    pub unit: Option<String>,
    pub unlimited: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FetchStatus {
    Ready,
    Unsupported(String),
    Error(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct AccountUsage {
    pub provider: String,
    pub provider_name: String,
    pub label: String,
    pub active: bool,
    pub billing: BillingKind,
    pub plan_type: String,
    pub plan_price: String,
    pub status: FetchStatus,
    pub windows: Vec<UsageWindow>,
    pub credits: Option<CreditBalance>,
    pub lifetime_usd: Option<f64>,
    pub lifetime_label: Option<String>,
}

/// Canonical `{ [provider]: { id: "unique-short-id", usage: { ... } } }` entry.
#[derive(Clone, Debug, PartialEq)]
pub struct AccountUsageEntry {
    pub id: String,
    pub usage: AccountUsage,
}

/// Per-server usage snapshot displayed in Settings › Usage and `/usage`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UsageSnapshot {
    pub loading: bool,
    pub accounts: BTreeMap<String, AccountUsageEntry>,
    pub tokens: TokenUsageSummary,
    pub error: Option<String>,
}

pub fn load(s: &mut dyn SettingsHost) {
    let key = s.settings_pages().server.key.clone();
    s.refresh_usage(&key);
}

fn bar_color(p: &Pal, percent: f32, limited: bool) -> Color {
    if limited || percent >= 95.0 {
        p.danger
    } else if percent >= 75.0 {
        p.v1_icon_warning
    } else {
        p.text
    }
}

fn format_money(val: f64, currency: &str) -> String {
    if currency.eq_ignore_ascii_case("USD") {
        if val > 0.0 && val < 0.01 {
            "<$0.01".to_owned()
        } else {
            format!("${val:.2}")
        }
    } else {
        format!("{val:.2} {currency}")
    }
}

fn format_credits(c: &CreditBalance) -> String {
    if c.unlimited {
        return "Unlimited".to_owned();
    }
    if let (Some(unit), Some(rem)) = (c.unit.as_deref(), c.remaining) {
        return format!("{} {unit} left", rem.round() as i64);
    }
    match (c.remaining, c.used, c.limit) {
        (Some(rem), _, Some(lim)) if lim > 0.0 => {
            format!("{} left of {}", format_money(rem, &c.currency), format_money(lim, &c.currency))
        }
        (Some(rem), _, _) => format!("{} balance", format_money(rem, &c.currency)),
        (_, Some(used), Some(lim)) if lim > 0.0 => {
            format!("{} / {}", format_money(used, &c.currency), format_money(lim, &c.currency))
        }
        (_, Some(used), _) => format!("{} used", format_money(used, &c.currency)),
        _ => "Active".to_owned(),
    }
}

fn format_duration(until_ms: i64, now_ms: i64) -> String {
    let mins = ((until_ms - now_ms) / 60_000).max(1);
    if mins >= 1440 {
        format!("Resets in {}d {}h", mins / 1440, (mins % 1440) / 60)
    } else if mins >= 60 {
        format!("Resets in {}h {}m", mins / 60, mins % 60)
    } else {
        format!("Resets in {mins}m")
    }
}

fn pill(p: &Pal, label: String, color: Color) -> El {
    row()
        .px(7.0)
        .py(2.0)
        .radius(999.0)
        .fill(p.layer2)
        .child(text(label).font(BADGE_STYLE).color(color))
}

fn track_bar(p: &Pal, used_percent: f32, limited: bool, height: f32) -> El {
    let left_frac = if limited {
        0.0
    } else {
        ((100.0 - used_percent) / 100.0).clamp(0.0, 1.0)
    };
    let fill = bar_color(p, used_percent, limited);
    row()
        .w_full()
        .h(height)
        .radius(height * 0.5)
        .fill(p.layer3)
        .clip_rounded(height * 0.5)
        .child(el().h(height).grow(left_frac).fill(fill))
        .child(el().h(height).grow(1.0 - left_frac))
}

fn provider_glyph(p: &Pal, provider: &str, size: f32) -> El {
    let glyph = provider_mark::icon_for(provider, None, None)
        .unwrap_or_else(|| provider_mark::mark(provider));
    el().size(size + 10.0, size + 10.0)
        .radius(6.0)
        .fill(p.layer2)
        .center()
        .child(icon(glyph, size).color(p.icon))
}

/// Renders one connected account as its own clean, open section (not a boxed card).
fn account_section(p: &Pal, key: &str, entry: &AccountUsageEntry, now_ms: i64) -> El {
    let u = &entry.usage;
    let plan_badge = if u.plan_price.is_empty() {
        u.plan_type.clone()
    } else {
        format!("{} · {}", u.plan_type, u.plan_price)
    };

    let mut meta = row().gap(6.0).center_y();
    if u.label != u.provider_name && !u.label.is_empty() {
        meta = meta.child(text(u.label.clone()).font(LINE).color(p.muted).truncate());
    }
    if u.active {
        meta = meta.child(pill(p, "Active".to_owned(), p.text));
    }

    let head = row()
        .w_full()
        .center_y()
        .gap(12.0)
        .child(provider_glyph(p, &u.provider, 18.0))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(3.0)
                .child(text(u.provider_name.clone()).font(NAME).color(p.text).truncate())
                .child(meta),
        )
        .child(pill(p, plan_badge, p.muted));

    let mut section = col()
        .key(format!("usage-account-{key}"))
        .w_full()
        .py(14.0)
        .gap(10.0)
        .child(head);

    if !u.windows.is_empty() {
        let mut chart = col().w_full().gap(8.0);
        for (i, w) in u.windows.iter().enumerate() {
            let left_pct = if w.limited { 0.0 } else { (100.0 - w.percent).clamp(0.0, 100.0) };
            let status_label = if w.unlimited {
                "Unlimited".to_owned()
            } else {
                format!("{}% left", left_pct.round() as i32)
            };
            let detail = if let Some(at) = w.resets_at_ms.filter(|&at| at > now_ms) {
                Some(format_duration(at, now_ms))
            } else if let (Some(rem), Some(lim)) = (w.remaining, w.limit) {
                Some(format!("{} / {} left", rem.round() as i64, lim.round() as i64))
            } else {
                None
            };
            let mut right = row().gap(8.0).center_y().child(
                text(status_label)
                    .font(NUM)
                    .color(if w.unlimited { p.text } else { bar_color(p, w.percent, w.limited) }),
            );
            if let Some(d) = detail {
                right = right.child(text(d).font(LINE).color(p.muted));
            }
            let mut block = col()
                .key(format!("usage-win-{key}-{i}"))
                .w_full()
                .gap(5.0)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(8.0)
                        .child(text(w.label.clone()).font(LINE).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
                        .child(right),
                );
            if !w.unlimited {
                block = block.child(track_bar(p, w.percent, w.limited, 7.0));
            }
            chart = chart.child(block);
        }
        section = section.child(chart);
    }

    if let Some(c) = &u.credits {
        let mut block = col().w_full().gap(5.0).child(
            row()
                .w_full()
                .center_y()
                .child(text("Balance").font(LINE).color(p.muted))
                .child(spacer())
                .child(text(format_credits(c)).font(NUM).color(p.text)),
        );
        if let (Some(used), Some(lim)) = (c.used, c.limit)
            && lim > 0.0
        {
            let pct = ((used / lim) * 100.0).clamp(0.0, 100.0) as f32;
            block = block.child(track_bar(p, pct, pct >= 100.0, 7.0));
        }
        section = section.child(block);
    }

    let lifetime_text = u
        .lifetime_label
        .clone()
        .or_else(|| u.lifetime_usd.filter(|&v| v >= 0.0).map(|v| format!("{} lifetime", format_money(v, "USD"))));
    if let Some(lbl) = lifetime_text {
        section = section.child(
            row()
                .w_full()
                .center_y()
                .child(text("Account spend").font(LINE).color(p.muted))
                .child(spacer())
                .child(text(lbl).font(NUM).color(p.text)),
        );
    }

    if u.windows.is_empty() && u.credits.is_none() && u.lifetime_label.is_none() && u.lifetime_usd.is_none() {
        let note = match &u.status {
            FetchStatus::Error(err) => err.clone(),
            FetchStatus::Unsupported(msg) => msg.clone(),
            FetchStatus::Ready => "This account has no active usage limits.".to_owned(),
        };
        section = section.child(text(note).font(BODY).color(p.muted).wrap().w_full());
    }

    section
}

/// Renders the shared Usage body for the active tab (Quotas or Token Usage).
pub fn render_tab_content<H: 'static>(
    p: &Pal,
    snap: &UsageSnapshot,
    tab: UsageTab,
    now_ms: i64,
    include_other_harnesses: bool,
    on_toggle_harnesses: fn(&mut H, bool, &mut Tx),
) -> El {
    match tab {
        UsageTab::Quotas => render_content(p, snap, now_ms),
        UsageTab::Tokens => super::usage_tokens::render(
            p,
            &snap.tokens,
            &snap.accounts,
            snap.loading,
            include_other_harnesses,
            on_toggle_harnesses,
        ),
    }
}

/// Renders the shared Quotas tab body (flat per-account sections separated by rules).
pub fn render_content(p: &Pal, snap: &UsageSnapshot, now_ms: i64) -> El {
    if snap.accounts.is_empty() {
        let (title, body) = if snap.loading {
            ("Loading usage…", "Fetching usage for your connected accounts.")
        } else if let Some(err) = &snap.error {
            ("Could not load usage", err.as_str())
        } else {
            (
                "No connected accounts",
                "Connect a provider in Settings → Providers to view usage.",
            )
        };
        return col()
            .key("usage-empty")
            .w_full()
            .py(16.0)
            .gap(6.0)
            .child(text(title).font(NAME).color(p.text))
            .child(text(body).font(BODY).color(p.muted).wrap().w_full());
    }

    let mut out = col().key("usage-body-stack").w_full();
    for (idx, (key, entry)) in snap.accounts.iter().enumerate() {
        if idx > 0 {
            out = out.child(rule(0.5, p.border));
        }
        out = out.child(account_section(p, key, entry, now_ms));
    }
    out
}

fn refresh_for_server(s: &mut dyn SettingsHost, key: &ServerKey, tx: &mut Tx) {
    s.refresh_usage(key);
    tx.instant();
}

fn select_usage_tab(s: &mut dyn SettingsHost, tab: UsageTab, tx: &mut Tx) {
    s.settings_pages_mut().usage_tab = tab;
    tx.instant();
}

fn toggle_other_harnesses(s: &mut dyn SettingsHost, enabled: bool, tx: &mut Tx) {
    let key = s.settings_pages().server.key.clone();
    s.set_usage_include_other_harnesses(enabled, &key, tx);
}

pub fn tab_bar<H: 'static>(
    p: &Pal,
    active: UsageTab,
    on_select: fn(&mut H, UsageTab, &mut Tx),
) -> El {
    let k = &kit(p);
    let mk = |tab: UsageTab, key: &str, label: &str| {
        let on = active == tab;
        widgets::button(label, if on { ButtonVariant::Neutral } else { ButtonVariant::Ghost })
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut H, tx: &mut Tx| on_select(s, tab, tx))
            .build(k)
            .key(key.to_owned())
    };
    row()
        .key("usage-tabs")
        .w_full()
        .pb(8.0)
        .gap(6.0)
        .child(mk(UsageTab::Quotas, "usage-tab-quotas", "Quotas"))
        .child(mk(UsageTab::Tokens, "usage-tab-tokens", "Token usage"))
}

pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let server_key = s.settings_pages().server.key.clone();
    let active_tab = s.settings_pages().usage_tab;
    let include_harnesses = s.usage_include_other_harnesses();
    let snap = s.usage_snapshot(&server_key);
    let now_ms = s.usage_now_ms();
    let refresh_key = server_key.clone();
    let refresh_btn = widgets::button(
        if snap.loading { "Refreshing…" } else { "Refresh" },
        ButtonVariant::Neutral,
    )
    .control_size(ControlSize::Regular)
    .disabled(snap.loading)
    .on_press(move |s: &mut H, tx: &mut Tx| refresh_for_server(s, &refresh_key, tx))
    .build(&kit(p))
    .key("settings-usage-refresh");

    let switcher = servers::switcher(s, p);
    let mut actions = row().gap(8.0).center_y();
    if let Some(sw) = switcher {
        actions = actions.child(sw);
    }
    actions = actions.child(refresh_btn);

    let body = col()
        .w_full()
        .gap(8.0)
        .child(tab_bar::<H>(p, active_tab, |s, tab, tx| select_usage_tab(s, tab, tx)))
        .child(render_tab_content::<H>(
            p,
            &snap,
            active_tab,
            now_ms,
            include_harnesses,
            |s, enabled, tx| toggle_other_harnesses(s, enabled, tx),
        ));

    page_with(
        p,
        "settings-usage-page",
        header_with(
            p,
            "Usage",
            "View usage limits, balances, plans, and token usage for your connected accounts.",
            Some(actions),
        ),
        body,
        true,
    )
}
