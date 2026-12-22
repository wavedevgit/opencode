import type { SpeechEngine, SpeechModule, SpeechResult } from "./types";

const MAX_CHUNK_CHARS = 500;
const engine: SpeechEngine = {
    url: "http://127.0.0.1:8880/v1/audio/speech",
    model: "kokoro",
    voice: "bf_emma",
    response_format: "wav",
};

function create(Audio: AudioService, Http: HttpService) {
    let playback: { phase: "idle" } | { phase: "speaking" } = { phase: "idle" };

    function stop() {
        playback = { phase: "idle" };
        Audio.Stop();
    }

    async function synthesize(text: string): Promise<Uint8Array | null> {
        try {
            const result = await Http.FetchAsync({
                url: engine.url,
                method: "POST",
                json: { model: engine.model, input: text, voice: engine.voice, response_format: engine.response_format, stream: false },
                responseType: "bytes",
                timeout: 120,
            });
            if (!result.ok || !result.bytes || result.bytes.length === 0) return null;
            return result.bytes;
        } catch (_) {
            return null;
        }
    }

    async function speak(text: string): Promise<SpeechResult> {
        stop();
        const current = { phase: "speaking" } as const;
        playback = current;
        try {
            const chunks = splitText(plainText(text));
            if (chunks.length === 0) return "done";
            let pending = synthesize(chunks[0]);
            for (let i = 0; i < chunks.length; i += 1) {
                const bytes = await pending;
                if (playback !== current) return "cancelled";
                if (bytes === null) return "server";
                if (i + 1 < chunks.length) pending = synthesize(chunks[i + 1]);
                let played = false;
                try {
                    played = await Audio.PlayBytesAsync(bytes, "audio/wav");
                } catch (_) {
                    played = false;
                }
                if (playback !== current) return "cancelled";
                if (!played) return "playback";
            }
            return "done";
        } finally {
            if (playback === current) playback = { phase: "idle" };
        }
    }

    return { stop, speak };
}

// Keep sentence context together while prefetching later chunks. Only oversized sentences split at spaces.
function splitText(text: string) {
    const clean = text.trim();
    if (clean === "") return [];
    if (clean.length <= MAX_CHUNK_CHARS) return [clean];
    const sentences: string[] = [];
    let start = 0;
    for (let i = 0; i < clean.length; i += 1) {
        const ch = clean[i];
        if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "\n") continue;
        let end = i + 1;
        while (end < clean.length && "\"')]}”’".includes(clean[end])) end += 1;
        if (ch !== "\n" && end < clean.length && !/\s/.test(clean[end])) continue;
        const piece = clean.slice(start, end).trim();
        if (piece !== "") sentences.push(piece);
        start = end;
        i = end - 1;
    }
    const tail = clean.slice(start).trim();
    if (tail !== "") sentences.push(tail);
    const pieces: string[] = [];
    for (const sentence of sentences) {
        let rest = sentence;
        while (rest.length > MAX_CHUNK_CHARS) {
            const space = rest.lastIndexOf(" ", MAX_CHUNK_CHARS);
            const cut = space < MAX_CHUNK_CHARS * 0.4 ? MAX_CHUNK_CHARS : space;
            pieces.push(rest.slice(0, cut).trim());
            rest = rest.slice(cut).trim();
        }
        if (rest !== "") pieces.push(rest);
    }
    const chunks: string[] = [];
    for (const piece of pieces) {
        const last = chunks.length - 1;
        if (last >= 0 && chunks[last].length + 1 + piece.length <= MAX_CHUNK_CHARS) {
            chunks[last] += ` ${piece}`;
            continue;
        }
        chunks.push(piece);
    }
    return chunks;
}

const speech: SpeechModule = { engine, create };
module.exports = speech;

// shortcut: covers common assistant Markdown; use a full parser if custom Markdown syntax is introduced.
function plainText(markdown: string) {
    return markdown
        .replace(/^\s*(`{3,}|~{3,}).*$/gm, "")
        .replace(/^\s{0,3}\[[^\]]+\]:\s+.*$/gm, "")
        .replace(/!\[([^\]]*)\]\([^\n]*?\)/g, "$1")
        .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
        .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
        .replace(/\[\^[^\]]+\]/g, "")
        .replace(/<((?:https?:\/\/|mailto:)[^>]+)>/g, "$1")
        .replace(/<[^>\n]+>/g, "")
        .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?)+/gm, "")
        .replace(/\s+#+\s*$/gm, "")
        .replace(/^\s*(?:[-*_]\s*){3,}$/gm, "")
        .replace(/^[ \t]*={3,}[ \t]*$/gm, "")
        .replace(/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, "")
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/gm, "")
        .replace(/\*\*([\s\S]*?)\*\*|__([\s\S]*?)__|~~([\s\S]*?)~~/g, (_: string, bold: string, under: string, strike: string) => bold ?? under ?? strike)
        .replace(/(^|[\s(])([*_])([^\n]+?)\2(?=[\s.,!?:;)]|$)/g, "$1$3")
        .replace(/`+([^`]+)`+/g, "$1")
        .replace(/^[ \t]*\|[ \t]*|[ \t]*\|[ \t]*$/gm, "")
        .replace(/\|/g, ", ")
        .replace(/\\([\\`*_{}\[\]()#+.!>~-])/g, "$1")
        .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " })[entity] ?? entity)
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
