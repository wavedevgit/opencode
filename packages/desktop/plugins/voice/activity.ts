import type { VoiceActivityModule, VoiceLive, VoiceTool } from "./types";

type Activity = { phase: "idle" } | { phase: "watching"; live: VoiceLive; step: string; tools: VoiceTool[] };

function create(Server: ServerService, Audio: AudioService, changed: () => void, audible: () => boolean) {
    let state: Activity = { phase: "idle" };
    let muted = false;
    let sounds = Promise.resolve();
    let cue: { phase: "idle" } | { phase: "playing" } = { phase: "idle" };

    // Subscribe once, then filter by the pinned server and temporary session. Never retain tool output.
    function update(event: ServerEvent) {
        if (state.phase !== "watching" || event.serverId !== state.live.options.server) return;
        const data: unknown = event.data;
        if (data === null || typeof data !== "object" || Array.isArray(data)) return;
        const payload = data as Record<string, unknown>;
        if (payload.sessionID !== state.live.id) return;
        if (event.type === "session.step.started" && typeof payload.assistantMessageID === "string") {
            state.step = payload.assistantMessageID;
            state.tools = [];
            changed();
            return;
        }
        if (event.type === "session.step.ended" || event.type === "session.step.failed" || event.type.startsWith("session.execution.")) {
            state.step = "";
            state.tools = [];
            changed();
            return;
        }
        if (!event.type.startsWith("session.tool.") || payload.assistantMessageID !== state.step || typeof payload.id !== "string") return;
        const tool = state.tools.find((item) => item.id === payload.id);
        if (event.type === "session.tool.input.started" && typeof payload.name === "string" && !tool) {
            const next: VoiceTool = { id: payload.id, name: payload.name, phase: "preparing" };
            state.tools = [...state.tools, next].slice(-8);
            changed();
            return;
        }
        if (!tool) return;
        const phase = event.type === "session.tool.called" ? "running"
            : event.type === "session.tool.success" ? "done"
            : event.type === "session.tool.failed" ? "failed" : null;
        if (phase === null || phase === tool.phase) return;
        tool.phase = phase;
        changed();
        const current = state;
        const name = tool.name;
        sounds = sounds.then(async () => {
            // Clearing a step's rows must not discard a queued sound from that step.
            if (state !== current || muted || !audible()) return;
            cue = { phase: "playing" };
            try {
                await Audio.PlayBytesAsync(tone(name, phase), "audio/wav");
            } finally {
                cue = { phase: "idle" };
            }
        }).catch(() => {});
    }

    ["session.step.started", "session.step.ended", "session.step.failed", "session.tool.input.started",
        "session.tool.called", "session.tool.success", "session.tool.failed", "session.execution."]
        .forEach((prefix) => Server.OnEvent(prefix, { server: "*" }).Connect(update));

    return {
        start(live: VoiceLive) { state = { phase: "watching", live, step: "", tools: [] }; },
        clear() { state = { phase: "idle" }; changed(); },
        tools() { return state.phase === "watching" ? state.tools : []; },
        muted() { return muted; },
        sounding() { return cue.phase === "playing"; },
        toggleMuted() { muted = !muted; changed(); },
    };
}

// Two-note chimes: tool names choose the pitch; completion rises and failure falls.
function tone(name: string, phase: VoiceTool["phase"]) {
    const sampleRate = 24000;
    const frames = 5760;
    const bytes = new Uint8Array(44 + frames * 2);
    const wav = new DataView(bytes.buffer);
    const tag = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
    };
    tag(0, "RIFF");
    wav.setUint32(4, bytes.length - 8, true);
    tag(8, "WAVEfmt ");
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true);
    wav.setUint16(22, 1, true);
    wav.setUint32(24, sampleRate, true);
    wav.setUint32(28, sampleRate * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    tag(36, "data");
    wav.setUint32(40, frames * 2, true);
    const hash = Array.from(name).reduce((value, ch) => (value * 31 + ch.charCodeAt(0)) >>> 0, 0);
    const frequency = 440 * Math.pow(2, (hash % 12) / 12);
    const interval = phase === "failed" ? 0.75 : phase === "done" ? 1.5 : 1.25;
    for (let i = 0; i < frames; i += 1) {
        const noteFrame = i % (frames / 2);
        const t = noteFrame / sampleRate;
        const pitch = frequency * (i < frames / 2 ? 1 : interval);
        const attack = Math.min(1, t / 0.008);
        const release = Math.min(1, (frames / 2 - noteFrame) / (sampleRate * 0.025));
        const envelope = attack * release * Math.exp(-t * 10);
        const value = Math.sin(2 * Math.PI * pitch * t) + 0.15 * Math.sin(4 * Math.PI * pitch * t);
        wav.setInt16(44 + i * 2, Math.round(value * envelope * 9000), true);
    }
    return bytes;
}

const activity: VoiceActivityModule = { create };
module.exports = activity;
