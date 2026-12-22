// A turn's web searches and page fetches (`session-ui/src/sources/sources.ts`): the steps its
// assistant messages ran, in order, and the distinct pages they met.


// The assistant messages of the turn user message `from` opened: up to the next user or shell
// message (`turnMessages`).
export type Source = { url: string; title: string | null; site: string; host: string };
type Tool = Record<string, unknown> & { state: Record<string, unknown> };
export type SourceStep =
    | { kind: "search"; id: string; query: string; status: "running" | "completed" | "error"; results: Source[]; error: string | null }
    | { kind: "fetch"; id: string; source: Source; path: string; status: "running" | "completed" | "error"; error: string | null };
export type Sources = { steps: SourceStep[]; sources: Source[] };

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object";
}

const turnMessages = function (messages: unknown[], from: string) {
    const out: Record<string, unknown>[] = [];
    let start = -1;
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (isRecord(m) && m.id === from) {
            start = i;
            break;
        }
    }
    if (start === -1) {
        return out;
    }
    for (let i = start + 1; i < messages.length; i++) {
        const m = messages[i];
        if (!isRecord(m) || m.type === "user" || m.type === "shell") {
            break;
        }
        if (m.type === "assistant") {
            out.push(m);
        }
    }
    return out;
};

function status(tool: Tool) {
    const state = tool.state !== null && typeof tool.state === "object" ? tool.state : {};
    const s = state.status;
    if (s === "streaming" || s == null) {
        return null;
    } else if (s === "running") {
        return "running";
    } else if (s === "completed") {
        return "completed";
    }
    return "error";
}

// `currentToolInput`: a running or finished tool's input object.
function input(tool: Tool): Record<string, unknown> | null {
    const i = tool.state.input;
    if (typeof i === "string") {
        return null;
    }
    return isRecord(i) ? i : {};
}

// `currentToolOutput`: a running tool's streamed output, or a finished one's text content.
function output(tool: Tool) {
    const state = tool.state;
    if (state.status === "running") {
        const meta = isRecord(state.metadata) ? state.metadata : {};
        return typeof meta.output === "string" ? meta.output : "";
    }
    const texts = [];
    if (Array.isArray(state.content)) {
        for (const c of state.content) {
            if (c !== null && typeof c === "object" && c.type === "text" && typeof c.text === "string") {
                texts.push(c.text);
            }
        }
    }
    return texts.join("\n");
}

function errorOf(tool: Tool) {
    if (tool.state.status !== "error") {
        return null;
    }
    const e = tool.state.error;
    return isRecord(e) && typeof e.message === "string" ? e.message : "";
}

// A web page's parts, or null for anything but an `http(s)` URL.
const turnSource = function (url: string): Source | null {
    let rest;
    if (url.startsWith("https://")) {
        rest = url.slice(8);
    } else if (url.startsWith("http://")) {
        rest = url.slice(7);
    } else {
        return null;
    }
    const authMatch = rest.match(/^([^/?#]*)/);
    const authority = authMatch ? authMatch[1] : "";
    const atIdx = authority.lastIndexOf("@");
    let host = atIdx !== -1 ? authority.slice(atIdx + 1) : authority;
    if (host.startsWith("[")) {
        const bracketMatch = host.match(/^(\[[^\]]*\])/);
        host = bracketMatch ? bracketMatch[1] : "";
    } else {
        const colonIdx = host.indexOf(":");
        if (colonIdx !== -1) {
            host = host.slice(0, colonIdx);
        }
    }
    if (host === "") {
        return null;
    }
    host = host.toLowerCase();
    const site = host.startsWith("www.") ? host.slice(4) : host;
    return { url, title: null, site, host };
};

// The websearch tool writes each result as a `## [title](url)` heading; a result without a title
// repeats its URL.
function results(text: string) {
    const out: Source[] = [];
    for (const line of text.split("\n")) {
        if (line.startsWith("## [") && line.endsWith(")")) {
            const split = line.lastIndexOf("](");
            if (split >= 4) {
                const result = turn.source(line.slice(split + 2, -1));
                if (result) {
                    const title = line.slice(4, split).trim();
                    result.title = title !== "" && title !== result.url ? title : null;
                    out.push(result);
                }
            }
        }
    }
    return out;
}

// The path and query after the host: `/a/b?c` (a trailing slash dropped, the fragment too).
function pathAndQuery(url: string) {
    const schemeIdx = url.indexOf("://");
    const rest = schemeIdx !== -1 ? url.slice(schemeIdx + 3) : url;
    const at = rest.search(/[/?#]/);
    const after = at !== -1 ? rest.slice(at) : "";
    const hashIdx = after.indexOf("#");
    const beforeFragment = hashIdx !== -1 ? after.slice(0, hashIdx) : after;
    const qIdx = beforeFragment.indexOf("?");
    let path;
    let query;
    if (qIdx !== -1) {
        path = beforeFragment.slice(0, qIdx);
        query = beforeFragment.slice(qIdx + 1);
    } else {
        path = beforeFragment;
        query = "";
    }
    return [path.replace(/\/+$/, ""), query !== "" ? `?${query}` : ""];
}

// One source per page: the scheme, `www.`, a trailing slash and the fragment don't make another.
function identity(url: string) {
    const s = turn.source(url);
    const [path, query] = pathAndQuery(url);
    return `${s ? s.site : ""}${path}${query}`;
}

function step(content: unknown): SourceStep | null {
    if (
        !isRecord(content) ||
        content.type !== "tool" ||
        !isRecord(content.state)
    ) {
        return null;
    }
    const tool = content as Tool;
    const st = status(tool);
    if (st == null) {
        return null;
    }
    const id = typeof content.id === "string" ? content.id : "";
    const args = input(tool) || {};
    if (content.name === "websearch") {
        return {
            kind: "search",
            id,
            query: typeof args.query === "string" ? args.query : "",
            status: st,
            results: st === "completed" ? results(output(tool)) : [],
            error: errorOf(tool),
        };
    } else if (content.name === "webfetch") {
        const s = typeof args.url === "string" ? turn.source(args.url) : null;
        if (s == null) {
            return null;
        }
        const [path, query] = pathAndQuery(s.url);
        return {
            kind: "fetch",
            id,
            source: s,
            path: path + query,
            status: st,
            error: errorOf(tool),
        };
    }
    return null;
}

const turnSources = function (messages: Record<string, unknown>[]): Sources {
    const steps: SourceStep[] = [];
    for (const m of messages) {
        if (Array.isArray(m.content)) {
            for (const c of m.content) {
                const s = step(c);
                if (s) {
                    steps.push(s);
                }
            }
        }
    }
    const seen = new Set();
    const sources: Source[] = [];
    function add(s: Source) {
        const key = identity(s.url);
        if (!seen.has(key)) {
            seen.add(key);
            sources.push(s);
        }
    }
    for (const s of steps) {
        if (s.kind === "search") {
            for (const r of s.results) {
                add(r);
            }
        } else if (s.status !== "error") {
            add(s.source);
        }
    }
    return { steps, sources };
};

const turn = { messages: turnMessages, source: turnSource, sources: turnSources };
module.exports = turn;
export type Turn = typeof turn;
