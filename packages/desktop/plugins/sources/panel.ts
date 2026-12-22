// A turn's Sources tab (`panel.tsx`, `session-ui/src/sources/sources-panel.tsx`, `sources.css`):
// its searches, each opening to the results it found, and the pages it opened, in the order they
// ran; a result or page opens in the browser. Its label is the globe, Sources and the count.

const ui = require("@opencode/ui");
import type { Turn, Sources, Source, SourceStep } from "./turn";
import type { SourcesEnv } from "./types";
const turn: Turn = require("./turn");


// The project avatar colours, so a site's tile reads like the app's other letter tiles.
const COLORS: SemanticToken[] = [
    "avatar-orange",
    "avatar-yellow",
    "avatar-cyan",
    "avatar-green",
    "avatar-red",
    "avatar-pink",
    "avatar-blue",
    "avatar-purple",
];

// FNV-1a over the site's code points, as Desktop's `hash` with `Math.imul`.
function hash(s: string) {
    let h = 2166136261;
    for (const ch of s) {
        h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
    }
    return h;
}

// Safety bound when walking backward through message history (50 * 200 = 10,000 messages).
const MAX_PAGES = 50;
// Keep extracted sources for the active session plus 2 recent sessions so tab switches stay instant.
const MAX_CACHED_SESSIONS = 3;
// Upper bound on per-turn cached `{ steps, sources }` summaries across retained sessions.
const MAX_CACHED_ENTRIES = 24;
// Upper bound on remembered search-step accordion states.
const MAX_EXPAND_ENTRIES = 256;

function moveToBack(order: string[], key: string) {
    const idx = order.indexOf(key);
    if (idx !== -1) {
        order.splice(idx, 1);
    }
    order.push(key);
}

function touchSession(env: SourcesEnv, session: string) {
    if (!session) {
        return;
    }
    const order = env.state.sessionOrder || (env.state.sessionOrder = []);
    moveToBack(order, session);
    const parsedOrder = env.state.parsedOrder || (env.state.parsedOrder = []);
    while (order.length > MAX_CACHED_SESSIONS) {
        const evicted = order.shift();
        if (evicted === session) {
            order.push(evicted);
            break;
        }
        for (let i = parsedOrder.length - 1; i >= 0; i--) {
            const k = parsedOrder[i];
            const entry = env.state.parsed[k];
            if (!entry || entry.session === evicted) {
                delete env.state.parsed[k];
                parsedOrder.splice(i, 1);
            }
        }
        for (const k of Object.keys(env.state.parsed)) {
            if (env.state.parsed[k].session === evicted) {
                delete env.state.parsed[k];
            }
        }
        env.Server.Invalidate(`/api/session/${evicted}/`);
    }
}

function touchParsedKey(env: SourcesEnv, cacheKey: string) {
    const parsedOrder = env.state.parsedOrder || (env.state.parsedOrder = []);
    moveToBack(parsedOrder, cacheKey);
}

function storeParsed(env: SourcesEnv, cacheKey: string, session: string, key: string, result: Sources) {
    env.state.parsed[cacheKey] = { key, session, result };
    const parsedOrder = env.state.parsedOrder || (env.state.parsedOrder = []);
    moveToBack(parsedOrder, cacheKey);
    while (parsedOrder.length > MAX_CACHED_ENTRIES) {
        const oldest = parsedOrder.shift();
        if (oldest !== cacheKey) {
            delete env.state.parsed[oldest];
        }
    }
}

// The session's messages as the server has them, paginated newest-first via `cursor.next`
// (omitting `order` on cursor pages per `packages/protocol/src/groups/message.ts:23-37`,
// matching `plugins/context/tab.js`) until the target turn `from` is reached. Only the compact
// extracted `{ steps, sources }` summary is retained in `env.state.parsed`, never raw messages.
function sourcesOf(env: SourcesEnv, session: string, from: string): [Sources, string] {
    touchSession(env, session);
    const s = env.Sessions.Get(session);
    const version = s ? s.messagesVersion : 0;
    const cacheKey = `${session}:${from}`;
    const cached = env.state.parsed[cacheKey];
    let path = `/api/session/${session}/message?limit=200&order=desc`;
    let pageVersion = version;
    const newest: unknown[] = [];
    let key = "";
    let found = false;
    let sawLoading = false;
    for (let page = 0; page < MAX_PAGES; page++) {
        const res = env.Server.Resource(path, pageVersion);
        if (res.status === "loading") {
            sawLoading = true;
            // When refreshing over a prior body (`generation > 0`), keep walking its cursor chain
            // so older pages stay registered in `half.reads` while page 1 reloads.
            if (res.generation === 0) {
                break;
            }
        }
        key = key === "" ? String(res.generation) : `${key}:${res.generation}`;
        const json = res.json;
        if (json === null || typeof json !== "object" || !Array.isArray(json.data)) {
            break;
        }
        for (const m of json.data) {
            if (!sawLoading) {
                newest.push(m);
            }
            if (m !== null && typeof m === "object" && m.id === from) {
                found = true;
                break;
            }
        }
        const nextCursor =
            json.cursor !== null &&
            typeof json.cursor === "object" &&
            typeof json.cursor.next === "string" &&
            json.cursor.next !== ""
                ? json.cursor.next
                : null;
        if (found || from === "" || nextCursor === null) {
            break;
        }
        // Older pages rarely change; the newest page carries the session's version.
        path = `/api/session/${session}/message?limit=200&cursor=${env.Server.EncodeUri(nextCursor)}`;
        pageVersion = 0;
    }
    if (sawLoading) {
        if (cached) {
            touchParsedKey(env, cacheKey);
            return [cached.result, cached.key];
        }
        return [{ steps: [], sources: [] }, "loading"];
    }
    if (cached && cached.key === key) {
        touchParsedKey(env, cacheKey);
        return [cached.result, key];
    }
    const messages = [];
    for (let i = newest.length - 1; i >= 0; i--) {
        messages.push(newest[i]);
    }
    const result = turn.sources(turn.messages(messages, from));
    storeParsed(env, cacheKey, session, key, result);
    return [result, key];
}

const panelLabel = function (env: SourcesEnv, view: View, props: PanelTabLabelProps) {
    const [sources, generation] = sourcesOf(env, props.sessionId, props.instance || "");
    const count = sources.sources.length;
    return view.Memo(`sources-label-${props.instance}`, `${count}:${generation}`, () => {
        const children = [
            ui.icon("globe", { size: 16, color: "text-muted" }),
            ui.text(env.I18n.T("title"), {
                size: 13,
                weight: "regular",
                lineHeight: 20,
                color: "text-muted",
                truncate: true,
                shrink: true,
                minW: 0,
            }),
        ];
        if (count > 0) {
            children.push(ui.text("\u00b7", { size: 13, weight: "regular", lineHeight: 20, color: "text-faint" }));
            children.push(
                ui.text(env.I18n.Number(count), {
                    size: 13,
                    weight: "regular",
                    lineHeight: 20,
                    tabular: true,
                    color: "text-faint",
                })
            );
        }
        return ui.row({ shrink: true, minW: 0, gap: 6, align: "center" }, children);
    });
};

// A site's letter tile (`SiteIcon` in letters mode): 16 round, on the avatar colour its name
// hashes to, the letter at 9/530 in the avatar ink, a hairline inside.
function letterTile(site: string) {
    const color = COLORS[hash(site) % COLORS.length];
    let first = "";
    for (const ch of site) {
        first = ch.toUpperCase();
        break;
    }
    return ui.row(
        { w: 16, h: 16, center: true, radius: 8, fill: color, border: "avatar-ring", borderWidth: 0.5 },
        [ui.text(first, { size: 9, weight: "medium", lineHeight: 9, color: "avatar-text" })]
    );
}

// The favicon a site serves at its root, as Desktop asks the site itself (`site-icon.tsx:27`).
function favicon(host: string) {
    return `https://${host}/favicon.ico`;
}

const FAVICON = Object.freeze({
    w: 16,
    h: 16,
    radius: 8,
    fit: "cover",
    placeholder: "surface-2",
    border: "avatar-ring",
    borderWidth: 0.5,
});

// A site's icon (`SiteIcon`, `site-icon.tsx:11-44`, `sources.css` `site-icon`): in letters mode
// its letter tile; in site mode its favicon covering the tile, on layer-02 while it loads
// (`[data-state]`) and fading in over 150 ms once it has, and the letter tile in its place once
// it failed. A failed favicon stays failed for the window, so later tiles of that host show the
// letter at once (`failed`).
function siteIcon(env: SourcesEnv, site: string, host: string, mode: string) {
    if (mode !== "site") {
        return letterTile(site);
    }
    return ui.image(FAVICON, { image: env.Images.Load(favicon(host)) }, letterTile(site));
}

function labelText(words: string) {
    return ui.text(words, { size: 12, weight: "regular", lineHeight: 16, tracking: 0.05, color: "text-faint" });
}

function errorText(err: string | null) {
    return err
        ? ui.text(err, { size: 12, weight: "regular", lineHeight: 16, color: "status-danger", wrap: true })
        : null;
}

// A row's three columns (`grid-template-columns: 16px minmax(0, 1fr) auto`, 10 apart, 8 in).
function stepRow(key: string, glyph: string, wordsNode: UiNode, count: UiNode | null, hover: boolean, extra: UiBoxProps) {
    const props: UiBoxProps = {
        key,
        role: "button",
        w: "full",
        pad: 8,
        gap: 10,
        radius: 8,
    };
    if (hover) {
        props.hover = "surface-hover";
    }
    for (const [k, v] of Object.entries(extra)) {
        props[k] = v;
    }
    const children = [
        ui.row({ w: 16, h: 16, center: true }, [ui.icon(glyph, { size: 14, color: "text-faint" })]),
        ui.col({ grow: 1, minW: 0, shrink: true }, [wordsNode]),
    ];
    if (count) {
        children.push(count);
    }
    return ui.row(props, children);
}

function words(lines: (UiNode | null)[]) {
    const out = [];
    for (const n of lines) {
        if (n) {
            out.push(n);
        }
    }
    return ui.col({ gap: 2 }, out);
}

// One result: its site's tile, then its title over its site (`sources-result`).
function result(env: SourcesEnv, view: View, r: Source, mode: string) {
    const title = r.title || r.url;
    return ui.row(
        {
            key: `sources-result-${r.url}`,
            role: "link",
            label: title,
            help: r.url,
            ml: 26,
            py: 6,
            px: 8,
            gap: 10,
            radius: 8,
            hover: "surface-hover",
            onPress: () => {
                env.Links.Open({ href: r.url });
            },
        },
        [
            siteIcon(env, r.site, r.host, mode),
            ui.col({ grow: 1, shrink: true, minW: 0 }, [
                ui.text(title, {
                    size: 13,
                    weight: "regular",
                    lineHeight: 16,
                    color: "text-chrome",
                    noWrap: true,
                    fadeOut: true,
                }),
                ui.text(r.site, {
                    size: 12,
                    weight: "regular",
                    lineHeight: 16,
                    tracking: 0.05,
                    color: "text-faint",
                    noWrap: true,
                    fadeOut: true,
                }),
            ]),
        ]
    );
}

const MONO = { size: 13, weight: "regular", lineHeight: 16, tracking: -0.04, mono: true, noWrap: true } as const;

function search(env: SourcesEnv, view: View, s: Extract<SourceStep, { kind: "search" }>, mode: string) {
    const I18n = env.I18n;
    const open = env.state.expand[s.id] === "open";
    const expandable = s.results.length > 0;
    const text = words([
        labelText(I18n.T(s.status === "error" ? "searchFailed" : "searched")),
        ui.text(s.query, {
            size: MONO.size,
            weight: MONO.weight,
            lineHeight: MONO.lineHeight,
            tracking: MONO.tracking,
            mono: true,
            noWrap: true,
            fadeOut: true,
            color: "text-chrome",
        }),
        errorText(s.error),
    ]);
    let count = null;
    if (s.status === "completed") {
        const n = expandable ? I18n.Number(s.results.length) : I18n.T("noResults");
        count = ui.text(n, {
            size: 12,
            weight: "regular",
            lineHeight: 16,
            tabular: true,
            h: 16,
            color: open && expandable ? "text-chrome" : "text-faint",
        });
    }
    const extra: UiBoxProps = {};
    if (expandable) {
        const id = s.id;
        extra.label = `${I18n.T("searched")} ${s.query}`;
        extra.onPress = () => {
            const order = env.state.expandOrder || (env.state.expandOrder = []);
            if (env.state.expand[id] === "open") {
                delete env.state.expand[id];
                const idx = order.indexOf(id);
                if (idx !== -1) {
                    order.splice(idx, 1);
                }
            } else {
                env.state.expand[id] = "open";
                moveToBack(order, id);
                while (order.length > MAX_EXPAND_ENTRIES) {
                    const oldest = order.shift();
                    if (oldest !== id) {
                        delete env.state.expand[oldest];
                    }
                }
            }
            env.refresh();
        };
    }
    const step = [stepRow(`sources-step-${s.id}`, "magnifying-glass", text, count, expandable, extra)];
    if (open && expandable) {
        const rows = [];
        for (const r of s.results) {
            rows.push(result(env, view, r, mode));
        }
        step.push(ui.col({ key: `sources-results-${s.id}`, w: "full", clip: true, pt: 2, pb: 6 }, rows));
    }
    return ui.col({ key: `sources-search-${s.id}`, w: "full" }, step);
}

function fetchStep(env: SourcesEnv, view: View, s: Extract<SourceStep, { kind: "fetch" }>) {
    const I18n = env.I18n;
    const detail = ui.row({ minW: 0 }, [
        ui.text(s.source.site, {
            size: MONO.size,
            weight: MONO.weight,
            lineHeight: MONO.lineHeight,
            tracking: MONO.tracking,
            mono: true,
            noWrap: true,
            color: "text-chrome",
        }),
        ui.text(s.path, {
            size: MONO.size,
            weight: MONO.weight,
            lineHeight: MONO.lineHeight,
            tracking: MONO.tracking,
            mono: true,
            noWrap: true,
            fadeOut: true,
            shrink: true,
            minW: 0,
            color: "text-muted",
        }),
    ]);
    const text = words([
        labelText(I18n.T(s.status === "error" ? "openFailed" : "opened")),
        detail,
        errorText(s.error),
    ]);
    const url = s.source.url;
    const row = stepRow(`sources-step-${s.id}`, "window-cursor", text, null, true, {
        label: `${I18n.T("opened")} ${url}`,
        help: url,
        onPress: () => {
            env.Links.Open({ href: url });
        },
    });
    return ui.col({ key: `sources-fetch-${s.id}`, w: "full" }, [row]);
}

const panelRender = function (env: SourcesEnv, view: View, props: PanelProps) {
    const from = props.instance || "";
    const [sources, generation] = sourcesOf(env, props.sessionId, from);
    const mode = env.Diagnostics.Get("sources.icons") === "site" ? "site" : "letters";
    const open = [];
    // What the shown favicons are doing, so the panel rebuilds as each lands or fails.
    const icons = [];
    for (const s of sources.steps) {
        if (s.kind === "search" && env.state.expand[s.id] === "open") {
            open.push(s.id);
            if (mode === "site") {
                for (const r of s.results) {
                    icons.push(env.Images.State(env.Images.Load(favicon(r.host))).status);
                }
            }
        }
    }
    const version = `${generation}:${open.join(",")}:${mode}:${icons.join(",")}:${env.Theme.Current().id}:${env.Theme.IsDark()}:${env.I18n.Locale().id}`;
    return view.Memo(`sources-${props.sessionId}-${from}`, version, () => {
        const steps = [];
        for (const s of sources.steps) {
            steps.push(s.kind === "search" ? search(env, view, s, mode) : fetchStep(env, view, s));
        }
        return ui.col({ key: "session-sources-panel", w: "full", h: "full", fill: "bg-base" }, [
            ui.col({ key: "sources-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, [
                ui.col({ key: "sources-panel", w: "full", gap: 2, pad: 8 }, steps),
            ]),
        ]);
    });
};

const panel = { label: panelLabel, render: panelRender };
module.exports = panel;
export type SourcesPanel = typeof panel;
