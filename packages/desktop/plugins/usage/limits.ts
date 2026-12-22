// The usage limits the server reports (`GET /api/experimental/usage/limits`, Desktop's
// `UsageLimits.Info`), and what the Usage dialog makes of them (`usage/limits.ts`): budgets
// ordered by what stops the member first, their notes, the callout, the action and the footer.

export type Meter = { percent: number; limited: boolean; resetsAt: number };
export type Go = { rolling: Meter; weekly: Meter; monthly: Meter };
export type Model = { provider: string; model: string; name: string };
type Budget = { id: string; limit: number; spent: number; eachMember: boolean; perModel: boolean; coversAll: boolean; models: (Model & { spent: number | null })[]; vendors: string[]; inputPriceAtLeast: number | null; picked: boolean; shared: boolean; resetsAt: number };
export type Info = { workspace: { name: string | null; usageUrl: string }; go: Go | null; budgets: Budget[] };

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

function parseMeter(input: unknown): Meter | null {
    const m = record(input);
    if (!m || typeof m !== "object") {
        return null;
    }
    if (
        typeof m.percent !== "number" ||
        typeof m.limited !== "boolean" ||
        typeof m.resetsAt !== "number"
    ) {
        return null;
    }
    return {
        percent: m.percent,
        limited: m.limited,
        resetsAt: Math.floor(m.resetsAt),
    };
}

function parseStrings(v: unknown) {
    const out: string[] = [];
    if (!Array.isArray(v)) {
        return out;
    }
    for (const item of v) {
        if (typeof item === "string") {
            out.push(item);
        }
    }
    return out;
}

// Parses the `data` payload of `/api/experimental/usage/limits`; null for anything else.
function parseInfo(input: unknown): Info | null {
    const raw = record(input);
    if (!raw || typeof raw !== "object") {
        return null;
    }
    const v = raw.workspace == null && raw.data && typeof raw.data === "object" ? record(raw.data) : raw;
    const w = record(v.workspace);
    if (!w || typeof w !== "object" || typeof w.usageURL !== "string") {
        return null;
    }
    if (!Array.isArray(v.budgets)) {
        return null;
    }

    let go: Go | null = null;
    const rawGo = record(v.go);
    if (rawGo) {
        const rolling = parseMeter(rawGo.rolling);
        const weekly = parseMeter(rawGo.weekly);
        const monthly = parseMeter(rawGo.monthly);
        if (rolling && weekly && monthly) {
            go = { rolling, weekly, monthly };
        }
    }

    const budgets: Budget[] = [];
    for (const input of v.budgets as unknown[]) {
        const b = record(input);
        if (
            b &&
            typeof b === "object" &&
            typeof b.id === "string" &&
            typeof b.limit === "number" &&
            typeof b.spent === "number" &&
            typeof b.resetsAt === "number"
        ) {
            const models: Budget["models"] = [];
            if (Array.isArray(b.models)) {
                for (const input of b.models as unknown[]) {
                    const m = record(input);
                    if (
                        m &&
                        typeof m === "object" &&
                        typeof m.providerID === "string" &&
                        typeof m.modelID === "string" &&
                        typeof m.name === "string"
                    ) {
                        models.push({
                            provider: m.providerID,
                            model: m.modelID,
                            name: m.name,
                            spent: typeof m.spent === "number" ? m.spent : null,
                        });
                    }
                }
            }
            budgets.push({
                id: b.id,
                limit: b.limit,
                spent: b.spent,
                eachMember: b.scope === "each",
                perModel: b.per === "model",
                coversAll: b.coverage === "all",
                models,
                vendors: parseStrings(b.vendors),
                inputPriceAtLeast: typeof b.inputPriceAtLeast === "number" ? b.inputPriceAtLeast : null,
                picked: b.picked === true,
                shared: b.shared === true,
                resetsAt: Math.floor(b.resetsAt),
            });
        }
    }

    return {
        workspace: {
            name: typeof w.name === "string" ? w.name : null,
            usageUrl: w.usageURL,
        },
        go,
        budgets,
    };
};

// Whether an HTTP 2xx server response explicitly returned `null` or `{"data": null}` (signed out).
function isSignedOutResponse(res: { ok: boolean; text?: string; json?: unknown }) {
    if (!res.ok) {
        return false;
    }
    const text = (res.text || "").trim();
    if (text === "null") {
        return true;
    }
    const json = record(res.json);
    if (json && json.workspace == null && json.data == null) {
        return /"data"\s*:\s*null/.test(text);
    }
    return false;
};

function budgetSpend(b: Budget, model: Model | null) {
    let matchedModel: Model | null = null;
    let matchedEntry: Budget["models"][number] | null = null;
    if (b.perModel && model != null) {
        for (const e of b.models) {
            if (e.provider === model.provider && e.model === model.model) {
                matchedModel = model;
                matchedEntry = e;
                break;
            }
        }
    }
    const spent = matchedEntry != null && matchedEntry.spent != null ? matchedEntry.spent : b.spent;
    return {
        current: matchedModel != null ? matchedModel.name : null,
        spent,
        reached: spent >= b.limit,
        left: Math.max(0, b.limit - spent),
    };
}

function budgetLabel(b: Budget) {
    const each = b.perModel;
    if (b.coversAll) {
        return { kind: "all" };
    }
    if (b.vendors.length > 0) {
        return { kind: "vendors", vendors: b.vendors, each, price: b.inputPriceAtLeast };
    }
    if (b.inputPriceAtLeast != null) {
        return { kind: "price", price: b.inputPriceAtLeast, each };
    }
    if (b.picked) {
        const names = b.models.map((m) => m.name);
        return { kind: "models", names, each };
    }
    return { kind: "each" };
}

function budgetAction(b: Budget) {
    if (!b.perModel) {
        return { kind: "other-models", vendors: b.vendors };
    }
    const room = [];
    for (let index = 0; index < b.models.length; index++) {
        const m = b.models[index];
        const left = Math.max(0, b.limit - (m.spent ?? 0));
        if (left > 0) {
            room.push({ index, name: m.name, left });
        }
    }
    room.sort((a, c) => {
        if (a.left !== c.left) {
            return c.left - a.left;
        }
        return a.index - c.index;
    });
    const top = room[0];
    return {
        kind: "other-models-each",
        vendors: b.vendors,
        limit: b.limit,
        suggestion: top ? { name: top.name, left: top.left } : null,
    };
}

// `modelUsage` (anomalyco/opencode#64409): the tightest applicable budget wins.
function modelLeft(info: Info, provider: string, model: string, served: boolean) {
    let best: number | null = null;
    for (const b of info.budgets) {
        let spent: number | null = null;
        if (b.coversAll) {
            if (served) {
                spent = b.spent;
            }
        } else {
            for (const e of b.models) {
                if (e.provider === provider && e.model === model) {
                    spent = b.perModel ? (e.spent ?? 0) : b.spent;
                    break;
                }
            }
        }
        if (spent != null) {
            const left = Math.max(0, b.limit - spent);
            if (best == null || left < best) {
                best = left;
            }
        }
    }
    return best;
};

// `usageView`: what the dialog shows for `info`; `credits` marks a workspace out of credits.
function view(info: Info, model: Model | null, credits: boolean) {
    const ranked = [];
    for (let index = 0; index < info.budgets.length; index++) {
        const b = info.budgets[index];
        ranked.push({ index, budget: b, spend: budgetSpend(b, model) });
    }
    // Stable ascending sort by remaining budget (`total_cmp` in Rust).
    ranked.sort((a, b) => {
        if (a.spend.left !== b.spend.left) {
            return a.spend.left - b.spend.left;
        }
        return a.index - b.index;
    });

    let blocking: Budget | null = null;
    let anyReached = false;
    let reachedModels: Budget | null = null;
    for (const entry of ranked) {
        if (entry.spend.reached) {
            anyReached = true;
            if (blocking == null && entry.budget.coversAll) {
                blocking = entry.budget;
            }
            if (reachedModels == null && !entry.budget.coversAll) {
                reachedModels = entry.budget;
            }
        }
    }

    let callout: { kind: "credits" } | { kind: "workspace" | "personal"; resetsAt: number } | null = null;
    if (credits) {
        callout = { kind: "credits" };
    } else if (blocking != null) {
        if (blocking.shared) {
            callout = { kind: "workspace", resetsAt: blocking.resetsAt };
        } else {
            callout = { kind: "personal", resetsAt: blocking.resetsAt };
        }
    }

    let resetsAt = 0;
    for (let i = 0; i < info.budgets.length; i++) {
        const b = info.budgets[i];
        if (i === 0 || b.resetsAt < resetsAt) {
            resetsAt = b.resetsAt;
        }
    }

    const count = ranked.length;
    const rows = [];
    for (let idx = 0; idx < ranked.length; idx++) {
        const entry = ranked[idx];
        const b = entry.budget;
        const s = entry.spend;
        const notes = [];
        if (idx === 0 && callout == null && !anyReached && count > 1) {
            notes.push({ kind: "runs-out-first" });
        }
        if (s.reached && b.coversAll) {
            notes.push({ kind: "includes-web-search" });
        }
        // A budget per model names the model it paused instead.
        if (s.reached && !b.coversAll && !b.perModel) {
            notes.push({ kind: "paused" });
        }
        if (!s.reached && blocking != null) {
            notes.push({ kind: "paused-by", shared: blocking.shared });
        }
        if (s.current != null) {
            notes.push({ kind: "current-model", name: s.current });
        }
        const sharing = b.eachMember ? "you" : b.shared ? "everyone" : "group";
        rows.push({
            label: budgetLabel(b),
            limit: b.limit,
            perModel: b.perModel,
            sharing,
            notes,
            reached: s.reached,
            spent: s.spent,
            left: s.left,
            fill: b.limit > 0 ? Math.min(1, s.spent / b.limit) : 1,
        });
    }

    const windows = info.go != null ? goRows(info.go) : null;

    let footer;
    if (info.budgets.length === 0) {
        footer = { kind: "credits-only" };
    } else if (credits) {
        footer = { kind: "budgets-reset", at: resetsAt };
    } else {
        footer = { kind: "resets", at: resetsAt };
    }

    return {
        workspace: info.workspace.name,
        callout,
        go: windows,
        budgets: rows,
        dimmed: callout != null,
        action: callout == null && reachedModels != null ? budgetAction(reachedModels) : null,
        footer,
    };
};

// `goRows` (`packages/app/src/usage/limits.ts`, `opencode#66849`): shortest window first.
function goRows(go: Go) {
    return [
        { window: "rolling", meter: go.rolling },
        { window: "weekly", meter: go.weekly },
        { window: "monthly", meter: go.monthly },
    ];
};

// `goMeter` (`packages/app/src/usage/limits.ts`, `opencode#66849`): highest window percent, or
// the latest reset among rate-limited windows.
function goMeter(go: Go) {
    const rows = goRows(go);
    let latestReset: number | null = null;
    let maxPercent = 0;
    for (const row of rows) {
        if (row.meter.limited) {
            if (latestReset == null || row.meter.resetsAt > latestReset) {
                latestReset = row.meter.resetsAt;
            }
        }
        if (row.meter.percent > maxPercent) {
            maxPercent = row.meter.percent;
        }
    }
    if (latestReset != null) {
        return { kind: "limited", resetsAt: latestReset };
    }
    return { kind: "used", percent: maxPercent };
};

// `format.money` (`packages/app/src/usage/format.ts`, `opencode#66845`): US dollars in the
// locale's currency pattern, cents always or (`auto`) only off a whole amount; a sliver
// below a cent reads `<$0.01` rather than `$0.00`.
function money(I18n: I18nService, value: number, auto?: boolean) {
    if (value > 0 && value < 0.01) {
        return (
            "<" +
            I18n.Number(0.01, { style: "currency", currency: "USD", maxFraction: 2, localePattern: true })
        );
    }
    const whole = auto && value % 1 === 0;
    return I18n.Number(value, {
        style: "currency",
        currency: "USD",
        maxFraction: whole ? 0 : 2,
        localePattern: true,
    });
};

const limits = { parseInfo, isSignedOutResponse, modelLeft, view, goRows, goMeter, money };
export type UsageLimits = typeof limits;
module.exports = limits;
