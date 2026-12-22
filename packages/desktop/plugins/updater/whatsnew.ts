// What's New after an update (`whats-new-machine.ts`, `whats-new.tsx`): at startup an unchanged
// version shows nothing; the first run, disabled release notes, and dev builds only remember the
// version (preserving any prior changelog tag); otherwise the changelog's desktop highlights since
// the version (or changelog tag) seen last load from `opencode.ai/changelog.json`. It only moves
// forward, so results match on the phase.

export type Media = { type: "image" | "video"; src: string; alt: string };
export type Highlight = { title: string; description: string; media: Media | null };
export type Content = { highlights: Highlight[] };
export type State = { status: "done" } | { status: "loading"; version: string; previousTag: string | null };
type Effect = { type: "mark-seen"; version: string; tag: string | null } | { type: "load"; previousVersion: string; previousTag: string | null; version: string; timeout: number } | { type: "abort-load" } | { type: "open"; content: Content };
type Event = { type: "load.failed" | "load.timed-out" | "disposed" } | { type: "loaded"; tag?: string; published?: boolean; content?: Content };

// Bounds the changelog request, so a stalled connection never opens a dialog mid-session.
const TIMEOUT = 15;

const CHANGELOG_URL = "https://opencode.ai/changelog.json";

const DONE = Object.freeze({ status: "done" });

// Dev and prerelease build versions (such as `0.0.0-dev-<n>`, `0.0.0-pr-<n>`, `-dev`,
// `-alpha`, `-canary`, `-nightly`) are never listed in `opencode.ai/changelog.json`.
function isDevVersion(version: unknown) {
    const v = normalize(version);
    if (!v) {
        return false;
    }
    const lower = v.toLowerCase();
    if (lower === "0.0.0" || lower.startsWith("0.0.0-") || lower.startsWith("0.0.0~")) {
        return true;
    }
    return /(?:^|[-.~+])(dev|alpha|canary|nightly)(?:$|[-.~+0-9])/.test(lower);
};

function init(input: { version: unknown; previousVersion: unknown; previousTag: unknown; enabled: boolean; channel: string }): [State, Effect[]] {
    const version = trimmedString(input.version);
    const previousVersion = trimmedString(input.previousVersion);
    const previousTag = trimmedString(input.previousTag);
    if (!version || previousVersion === version) {
        return [DONE, []];
    }
    if (!previousVersion || !input.enabled || input.channel === "dev" || isDevVersion(version)) {
        return [DONE, [{ type: "mark-seen", version, tag: previousTag }]];
    }
    return [
        { status: "loading", version, previousTag },
        [{ type: "load", previousVersion, previousTag, version, timeout: TIMEOUT }],
    ];
};

function transition(state: State, event: Event): [State, Effect[]] {
    if (state.status === "done") {
        return [state, []];
    }
    // A failed, abandoned, or not-yet-published load leaves the release unseen, so the next start
    // tries again.
    if (
        event.type === "load.failed" ||
        event.type === "load.timed-out" ||
        event.type === "disposed" ||
        (event.type === "loaded" && event.published === false)
    ) {
        return [DONE, [{ type: "abort-load" }]];
    }
    const tag = event.type === "loaded" ? text(event.tag) || state.previousTag || null : state.previousTag || null;
    const seen: Effect[] = [{ type: "abort-load" }, { type: "mark-seen", version: state.version, tag }];
    const content = event.type === "loaded" ? event.content : null;
    if (!content || !Array.isArray(content.highlights) || content.highlights.length === 0) {
        return [DONE, seen];
    }
    seen.push({ type: "open", content });
    return [DONE, seen];
};

// A trimmed, non-empty string (rejects non-strings such as numbers so startup state agrees with `init.js`).
function trimmedString(value: unknown) {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
}

// A trimmed, non-empty string, or a number written out.
function text(value: unknown) {
    if (typeof value === "number") {
        return String(value);
    }
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
}

// Strips simple inline Markdown from `notes.features` text so plain `ui.text` reads cleanly.
function plainText(value: unknown) {
    const raw = text(value);
    if (!raw) {
        return null;
    }
    const clean = raw
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
    return clean === "" ? null : clean;
}

// Only allow explicit `https://` URLs with a non-empty host so untrusted changelog media can
// never resolve to local plugin files or authenticated requests against the active server.
function isHttpsUrl(value: string) {
    return /^https:\/\/[^\s/?#\\]+[^\s]*$/i.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

function parseMedia(input: unknown, fallbackAlt: string): Media | null {
    const value = record(input);
    if (value === null || typeof value !== "object") {
        return null;
    }
    let kind = text(value.type);
    const src = text(value.src) || text(value.url);
    kind = kind ? kind.toLowerCase() : null;
    if (!src || !isHttpsUrl(src) || (kind !== "image" && kind !== "video")) {
        return null;
    }
    return { type: kind, src, alt: text(value.alt) || fallbackAlt };
}

function highlight(input: unknown): Highlight | null {
    const item = record(input);
    if (item === null || typeof item !== "object") {
        return null;
    }
    const title = text(item.title);
    const description = text(item.description) || text(item.shortDescription);
    if (!title || !description) {
        return null;
    }
    return { title, description, media: parseMedia(item.media, title) };
}

// A `notes.features` entry applies to Desktop when its `areas` list includes Desktop or is empty
// (untagged top-level highlights such as cross-app releases).
function desktopArea(areas: unknown) {
    if (!Array.isArray(areas) || areas.length === 0) {
        return true;
    }
    for (const area of areas) {
        const label = text(area);
        if (label && label.toLowerCase().includes("desktop")) {
            return true;
        }
    }
    return false;
}

function noteHighlights(release: Record<string, unknown>): Highlight[] {
    const notes = record(release.notes);
    const features: unknown[] = notes && Array.isArray(notes.features) ? notes.features : [];
    if (features.length === 0) {
        return [];
    }
    const rawMedia: unknown[] = notes && Array.isArray(notes.media) ? notes.media : [];
    const mediaList: Media[] = [];
    for (const m of rawMedia) {
        const parsed = parseMedia(m, "");
        if (parsed) {
            mediaList.push(parsed);
        }
    }
    const items: Highlight[] = [];
    for (const input of features) {
        const feature = record(input);
        if (feature === null || typeof feature !== "object" || !desktopArea(feature.areas)) {
            continue;
        }
        const title = plainText(feature.title);
        if (!title) {
            continue;
        }
        const description =
            plainText(feature.body) || plainText(feature.description) || plainText(feature.shortDescription) || "";
        let media = parseMedia(feature.media, title);
        if (!media && mediaList.length > 0) {
            const titleLower = title.toLowerCase();
            for (const candidate of mediaList) {
                if (candidate.alt && candidate.alt.toLowerCase().includes(titleLower)) {
                    media = { type: candidate.type, src: candidate.src, alt: candidate.alt };
                    break;
                }
            }
        }
        items.push({ title, description, media });
    }
    if (items.length === 1 && !items[0].media && mediaList.length === 1) {
        const only = mediaList[0];
        items[0].media = { type: only.type, src: only.src, alt: only.alt || items[0].title };
    }
    return items;
}

function normalize(value: unknown) {
    const v = text(value);
    if (!v) {
        return null;
    }
    return v.startsWith("v") || v.startsWith("V") ? v.slice(1) : v;
}

// The desktop highlights of the releases from `current` back to `previous` (or `previousTag`),
// at most 5, each once, together with the newest tag covered and whether `current` is published in
// the changelog. Dev builds never match `opencode.ai/changelog.json` and return no highlights.
// When `current` is not found in the changelog, `published` is `false` so the caller leaves the
// release unseen and retries on the next launch instead of showing another release's notes. When
// `current` matches but neither `previous` nor `previousTag` is in the changelog (e.g., moving from
// a dev build without a prior production tag), only `current`'s own release is included.
function resolve(changelog: unknown, current: string, previous: string, previousTag?: string): { highlights: Highlight[]; tag: string | null; published: boolean } {
    if (isDevVersion(current)) {
        return { highlights: [], tag: text(previousTag), published: false };
    }
    const container = record(changelog);
    const releases =
        container && Array.isArray(container.releases)
            ? container.releases as unknown[]
            : changelog;
    if (!Array.isArray(releases)) {
        return { highlights: [], tag: text(previousTag), published: false };
    }
    const list: { tag: string | null; highlights: Highlight[] }[] = [];
    for (const input of releases as unknown[]) {
        const release = record(input);
        if (release === null || typeof release !== "object") {
            continue;
        }
        const items: Highlight[] = [];
        const groups: unknown[] = Array.isArray(release.highlights) ? release.highlights : [];
        for (const input of groups) {
            const group = record(input);
            const source = group !== null && typeof group === "object" ? text(group.source) : null;
            if (!source || !source.toLowerCase().includes("desktop")) {
                continue;
            }
            if (Array.isArray(group.items)) {
                for (const item of group.items) {
                    const h = highlight(item);
                    if (h) {
                        items.push(h);
                    }
                }
            } else {
                const h = highlight(group);
                if (h) {
                    items.push(h);
                }
            }
        }
        list.push({
            tag: text(release.tag) || text(release.tag_name) || text(release.name),
            highlights: items.length > 0 ? items : noteHighlights(release),
        });
    }
    const now = normalize(current);
    const before = normalize(previous);
    const beforeTag = normalize(previousTag);
    let start = -1;
    for (let i = 0; i < list.length; i++) {
        if (now && normalize(list[i].tag) === now) {
            start = i;
            break;
        }
    }
    if (start === -1) {
        return { highlights: [], tag: text(previousTag), published: false };
    }
    let finish = list.length;
    let matchedPrevious = false;
    let matchedPreviousTag = false;
    for (let i = 0; i < list.length; i++) {
        if (before && normalize(list[i].tag) === before) {
            finish = i < start ? start : i;
            matchedPrevious = true;
            break;
        }
    }
    if (!matchedPrevious && beforeTag) {
        for (let i = 0; i < list.length; i++) {
            if (normalize(list[i].tag) === beforeTag) {
                finish = i < start ? start : i;
                matchedPreviousTag = true;
                break;
            }
        }
    }
    if (!matchedPrevious && !matchedPreviousTag) {
        finish = start + 1;
    }
    const seen = new Set<string>();
    const out: Highlight[] = [];
    for (let i = start; i < finish; i++) {
        for (const h of list[i].highlights) {
            const key = `${h.title}\n${h.description}\n${h.media ? h.media.type : ""}\n${h.media ? h.media.src : ""}`;
            if (!seen.has(key) && out.length < 5) {
                seen.add(key);
                out.push(h);
            }
        }
    }
    const latestTag = list[start].tag || text(previousTag);
    return { highlights: out, tag: latestTag, published: true };
};

function highlights(changelog: unknown, current: string, previous: string, previousTag?: string) {
    return resolve(changelog, current, previous, previousTag).highlights;
};

module.exports = { TIMEOUT, CHANGELOG_URL, isDevVersion, init, transition, resolve, highlights };
