// Desktop's built-in Voice plugin: reads assistant replies aloud with Kokoro and holds a live
// voice chat in a panel with an orb. Kokoro is an external local OpenAI-compatible server
// (`http://127.0.0.1:8880/v1/audio/speech`); Hex is the host's local speech-to-text service.

import type { SpeechModule, VoiceActivityModule, VoiceInputModule, VoiceLive, VoiceMessage, VoicePanel, VoicePanelEnv, VoicePhase, VoiceSessionModule, VoiceState } from "./types";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const Speech: SpeechModule = require("./speech");
const VoiceSession: VoiceSessionModule = require("./session");
const VoiceActivity: VoiceActivityModule = require("./activity");
const VoiceInput: VoiceInputModule = require("./input");

let _panel: VoicePanel | null = null;
function getPanel(): VoicePanel {
    return _panel || (_panel = require("./panel"));
}

const CAPTURE_OPTS: AudioCaptureOptions = Object.freeze({ format: "wav", sampleRate: 16000, channels: 1, maxSeconds: 120 });
const TICK_MS = 50;
const TICK_SEC = TICK_MS / 1000;
const WATCH_MS = 250;
const HEARTBEAT_MS = 1000;
const HEARTBEAT_STALE_MS = 2500;
const SILENCE_MS = 1000;
const MAX_TURN_MS = 30000;
const CAPTURE_RETRY_SEC = 0.4;
const CAPTURE_MAX_RETRIES = 3;
const CAPTURE_LEVEL_STALE_MS = 3000;
const NOISE_INITIAL = 0.0025;
const NOISE_MIN = 0.0002;
const NOISE_MAX = 0.04;
const LISTEN_MIN = 0.008;
const LISTEN_FLOOR_SCALE = 1.8;
const LISTEN_FLOOR_ADD = 0.002;
const LISTEN_FRAMES = 4;
const BARGE_MIN = 0.018;
const BARGE_FLOOR_SCALE = 2.6;
const BARGE_FLOOR_ADD = 0.006;
const BARGE_FRAMES = 3;
const MAX_MESSAGES = 40;

module.exports = plugin.defineWindow((ctx) => {
    const Audio = ctx.GetService("Audio");
    const Http = ctx.GetService("Http");
    const Hex = ctx.GetService("Hex");
    const Toast = ctx.GetService("Toast");
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Store = ctx.GetService("Store");
    const System = ctx.GetService("System");
    const Theme = ctx.GetService("Theme");

    const chats = Store.SessionValue<{ messages: VoiceMessage[] }>("chat", { messages: [] });
    const changed = ctx.CreateSignal<[]>();
    const pulse = ctx.CreateSignal<[]>();
    let disposed = false;
    let counter = 0;
    let tickHandle: TaskHandle | null = null;

    function refresh() {
        if (!disposed) changed.Fire();
    }

    function saved(session: string) {
        const v = chats.Get(session);
        return v && typeof v === "object" && Array.isArray(v.messages) ? v.messages : [];
    }

    function nextMessageId() {
        counter += 1;
        return `${System.Now().toString(16)}-${counter.toString(16)}`;
    }

    function pushMessage(session: string, role: VoiceMessage["role"], text: string) {
        const messages = [...saved(session), { id: nextMessageId(), role, text }];
        if (messages.length > MAX_MESSAGES) {
            messages.splice(0, messages.length - MAX_MESSAGES);
        }
        chats.Set(session, { messages });
        refresh();
    }

    const speech = Speech.create(Audio, Http);
    const stopAudio = speech.stop;
    const speak = speech.speak;
    const activity = VoiceActivity.create(Server, Audio, refresh, () => voice.phase === "thinking");

    // Pin every request to the owning server, including cleanup after navigation switches servers.
    function liveRequest(live: VoiceLive, method: HttpMethod, suffix: string, body?: unknown) {
        return Server.RequestAsync(method, `/api/session/${Server.EncodeUri(live.id)}${suffix}`, body, live.options);
    }

    async function deleteLive(live: VoiceLive) {
        // Dispatch synchronously: a disposing VM cannot be relied on to run another spawned task.
        try {
            const result = await liveRequest(live, "DELETE", "");
            if (!disposed && !result.ok && result.status !== 404) {
                Toast.Error(I18n.T("error.title"), I18n.T("error.cleanup"));
            }
        } catch (_) {
            if (!disposed) Toast.Error(I18n.T("error.title"), I18n.T("error.cleanup"));
        } finally {
            live.state = "closed";
        }
    }

    function closeLive(live: VoiceLive | null) {
        if (live == null || live.state === "closing" || live.state === "closed") return;
        live.state = "closing";
        // DELETE already interrupts, waits for idle, cancels jobs and removes child sessions.
        deleteLive(live);
    }

    function interruptLive(live: VoiceLive | null) {
        if (live == null || live.state !== "ready") return;
        const admission = live.admission;
        live.barrier = (async () => {
            try {
                // Don't let an in-flight admission land after the interrupt or a newer voice prompt.
                const prompt = admission == null ? null : await admission;
                const result = await liveRequest(live, "POST", "/interrupt");
                if (!result.ok) throw new Error("Voice interrupt failed");
                const id = VoiceSession.admittedId(prompt?.json);
                if (id !== "") {
                    const cancelled = await liveRequest(live, "DELETE", `/inbox/${Server.EncodeUri(id)}`);
                    if (!cancelled.ok) throw new Error("Voice inbox cancellation failed");
                }
            } catch (_) {
                if (!disposed && voice.live === live) failVoice("error.generate");
            }
        })();
    }

    // Live voice chat: one continuously supervised native capture backs listening, barge-in and
    // assistant turns. The host emits `Audio.Capture.<id>.Level` RMS frames at ~20 Hz; Hex
    // transcribes the WAV returned by StopAsync, and Kokoro reads the reply.
    const voice: VoiceState = {
        phase: "idle",
        session: null,
        live: null,
        token: 0,
        capture: null,
        captureConn: null,
        captureSeq: 0,
        acquiringSeq: 0,
        stopping: 0,
        stopSeq: 0,
        captureStartedAt: 0,
        phaseStartedAt: 0,
        retries: 0,
        retryTimer: null,
        energy: 0,
        inputLevel: 0,
        lastLevelAt: 0,
        heard: false,
        highFrames: 0,
        highStartedAt: 0,
        speechStartedAt: 0,
        lastVoiceAt: 0,
        listeningStartedAt: 0,
        bargeFrames: 0,
        bargeStartedAt: 0,
        noiseFloor: NOISE_INITIAL,
        seen: 0,
        lastPing: 0,
        lastHealthAt: 0,
    };

    function clamp01(value: number) {
        return value < 0 ? 0 : value > 1 ? 1 : value;
    }

    function clampNoise(value: number) {
        return value < NOISE_MIN ? NOISE_MIN : value > NOISE_MAX ? NOISE_MAX : value;
    }

    function stopTick() {
        if (tickHandle != null) {
            task.cancel(tickHandle);
            tickHandle = null;
        }
    }

    function setPhase(phase: VoicePhase) {
        if (voice.phase === phase) return;
        voice.phase = phase;
        voice.phaseStartedAt = System.Now();
        if (phase === "idle") {
            voice.energy = 0;
            stopTick();
        }
    }

    function resetUtterance() {
        voice.heard = false;
        voice.highFrames = 0;
        voice.highStartedAt = 0;
        voice.speechStartedAt = 0;
        voice.lastVoiceAt = 0;
        voice.bargeFrames = 0;
        voice.bargeStartedAt = 0;
        voice.inputLevel = 0;
        voice.listeningStartedAt = 0;
    }

    function enterListening() {
        setPhase("listening");
        resetUtterance();
        voice.listeningStartedAt = System.Now();
    }

    function detachCapture() {
        const capture = voice.capture;
        const connection = voice.captureConn;
        voice.capture = null;
        voice.captureConn = null;
        if (connection != null) {
            try {
                connection.Disconnect();
            } catch (_) {}
        }
        return capture;
    }

    function discardCapture(capture: AudioCaptureHandle | null) {
        if (capture == null) return;
        try {
            capture.Cancel();
        } catch (_) {}
    }

    function captureRecording(capture: AudioCaptureHandle) {
        try {
            return capture.Recording() === true;
        } catch (_) {
            return false;
        }
    }

    function resetVoice() {
        const live = voice.live;
        voice.live = null;
        activity.clear();
        stopTick();
        if (voice.retryTimer != null) {
            task.cancel(voice.retryTimer);
            voice.retryTimer = null;
        }
        voice.token += 1;
        voice.captureSeq += 1;
        voice.acquiringSeq = 0;
        voice.stopSeq += 1;
        voice.stopping = 0;
        discardCapture(detachCapture());
        voice.phase = "idle";
        voice.session = null;
        voice.phaseStartedAt = 0;
        voice.captureStartedAt = 0;
        voice.retries = 0;
        voice.energy = 0;
        voice.noiseFloor = NOISE_INITIAL;
        voice.lastLevelAt = 0;
        voice.seen = 0;
        voice.lastPing = 0;
        voice.lastHealthAt = 0;
        resetUtterance();
        closeLive(live);
    }

    function cancelVoice() {
        if (voice.phase === "idle" && voice.session == null) return;
        stopAudio();
        resetVoice();
        refresh();
    }

    function failVoice(key: string | null) {
        stopAudio();
        resetVoice();
        refresh();
        if (key != null) Toast.Error(I18n.T("error.title"), I18n.T(key));
    }

    function attachCapture(handle: AudioCaptureHandle, session: string) {
        const startedAt = System.Now();
        voice.capture = handle;
        voice.captureStartedAt = startedAt;
        voice.lastLevelAt = startedAt;
        resetUtterance();
        try {
            const connection = handle.Level.Connect((level) => {
                if (disposed || voice.capture !== handle || voice.session !== session) return;
                onLevel(level, session);
            });
            voice.captureConn = connection;
        } catch (_) {
            voice.captureConn = null;
        }
        if (voice.phase === "starting") setPhase("listening");
        if (voice.phase === "listening") {
            voice.listeningStartedAt = startedAt;
            refresh();
        }
    }

    function captureFailed(session: string) {
        if (disposed || voice.session !== session || voice.phase === "idle") return;
        if (voice.retries < CAPTURE_MAX_RETRIES) {
            voice.retries += 1;
            voice.retryTimer = task.delay(CAPTURE_RETRY_SEC, () => {
                voice.retryTimer = null;
                if (disposed || voice.session !== session || voice.phase === "idle") return;
                acquireCapture();
            });
            return;
        }
        failVoice("error.capture");
    }

    function acquireCapture() {
        const session = voice.session;
        if (disposed || session == null || voice.phase === "idle" || voice.live == null || voice.live.state !== "ready") return;
        if (voice.capture != null || voice.acquiringSeq !== 0 || voice.retryTimer != null || voice.stopping !== 0) return;
        const seq = ++voice.captureSeq;
        voice.acquiringSeq = seq;
        task.spawn(async () => {
            let handle: AudioCaptureHandle | null = null;
            try {
                handle = await Audio.StartCaptureAsync(CAPTURE_OPTS);
            } catch (_) {
                handle = null;
            }
            if (disposed || voice.session !== session || voice.phase === "idle" || voice.captureSeq !== seq) {
                if (voice.acquiringSeq === seq) voice.acquiringSeq = 0;
                discardCapture(handle);
                return;
            }
            voice.acquiringSeq = 0;
            if (handle == null) {
                captureFailed(session);
                return;
            }
            if (voice.capture != null) {
                discardCapture(handle);
                return;
            }
            voice.retries = 0;
            attachCapture(handle, session);
        });
    }

    function onListeningLevel(level: number, now: number) {
        const floor = voice.noiseFloor;
        const threshold = Math.max(LISTEN_MIN, floor * LISTEN_FLOOR_SCALE + LISTEN_FLOOR_ADD);
        if (level >= threshold) {
            if (voice.highFrames === 0) voice.highStartedAt = now;
            voice.highFrames += 1;
            if (voice.highFrames >= LISTEN_FRAMES) {
                if (!voice.heard) {
                    voice.heard = true;
                    voice.speechStartedAt = voice.highStartedAt > 0 ? voice.highStartedAt : now;
                }
                voice.lastVoiceAt = now;
            } else if (voice.heard) {
                voice.lastVoiceAt = now;
            }
        } else {
            voice.highFrames = 0;
            const tail = Math.max(threshold * 0.55, floor * 1.5 + 0.001);
            if (voice.heard && level >= tail) voice.lastVoiceAt = now;
        }
        if (level < threshold) {
            const alpha = level < floor ? 0.15 : 0.05;
            voice.noiseFloor = clampNoise(floor + (level - floor) * alpha);
        }
    }

    function onLevel(value: number, session: string) {
        if (disposed || voice.session !== session || voice.phase === "idle") return;
        const level = typeof value === "number" && Number.isFinite(value) ? clamp01(value) : 0;
        const now = System.Now();
        voice.lastLevelAt = now;
        voice.inputLevel = level;
        if (voice.phase === "listening") {
            onListeningLevel(level, now);
            return;
        }
        if (voice.phase === "starting") return;
        // Our tool chime must not interrupt its own tool; keep monitoring the microphone afterward.
        if (activity.sounding()) {
            voice.bargeFrames = 0;
            voice.bargeStartedAt = 0;
            return;
        }
        const threshold = voice.phase === "speaking"
            ? Math.max(BARGE_MIN, voice.noiseFloor * BARGE_FLOOR_SCALE + BARGE_FLOOR_ADD)
            : Math.max(LISTEN_MIN, voice.noiseFloor * LISTEN_FLOOR_SCALE + LISTEN_FLOOR_ADD);
        if (level >= threshold) {
            voice.bargeFrames += 1;
            if (voice.bargeFrames === 1) voice.bargeStartedAt = now;
            if (voice.bargeFrames >= BARGE_FRAMES) {
                const onset = voice.bargeStartedAt > 0 ? voice.bargeStartedAt : now;
                bargeIn(session, onset);
            }
        } else {
            voice.bargeFrames = 0;
            voice.bargeStartedAt = 0;
        }
    }

    function bargeIn(session: string, onset: number) {
        if (disposed || voice.session !== session) return;
        const previous = voice.phase;
        if (previous === "idle" || previous === "listening" || previous === "starting") return;
        voice.token += 1;
        stopAudio();
        activity.clear();
        if (previous === "thinking") interruptLive(voice.live);
        // Keep a live monitoring capture as the new utterance capture; replace a stopped one.
        if (voice.capture == null || !captureRecording(voice.capture)) {
            discardCapture(detachCapture());
        }
        const at = onset > 0 ? onset : System.Now();
        voice.bargeStartedAt = at;
        voice.speechStartedAt = at;
        voice.heard = true;
        voice.highFrames = 0;
        voice.highStartedAt = at;
        voice.bargeFrames = 0;
        voice.lastVoiceAt = System.Now();
        voice.listeningStartedAt = at;
        setPhase("listening");
        if (voice.capture == null && voice.acquiringSeq === 0 && voice.retryTimer == null && voice.stopping === 0) {
            acquireCapture();
        }
        refresh();
    }

    // Trim leading monitoring audio from a standard 44-byte-header PCM16 WAV when a reused
    // capture already contains assistant playback or thinking audio.
    function trimWavTail(wav: Uint8Array, cutMs: number) {
        if (!wav || typeof wav.length !== "number" || wav.length <= 44 || !(cutMs > 0)) return wav;
        const bytes = wav;
        const view = new DataView(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength || bytes.length);
        const channels = view.getUint16(22, true) || 1;
        const sampleRate = view.getUint32(24, true) || 16000;
        const bits = view.getUint16(34, true) || 16;
        const blockAlign = Math.max(1, view.getUint16(32, true) || channels * Math.max(1, bits >> 3));
        const byteRate = Math.max(1, view.getUint32(28, true) || sampleRate * blockAlign);
        const dataSize = Math.min(view.getUint32(40, true), bytes.length - 44);
        if (dataSize <= 0) return bytes;
        let cut = Math.floor((cutMs / 1000) * byteRate);
        cut -= cut % blockAlign;
        if (cut <= 0) return bytes;
        if (cut > dataSize) cut = dataSize;
        const keep = dataSize - cut;
        const out = new Uint8Array(44 + keep);
        out.set(bytes.subarray(0, 44), 0);
        if (keep > 0) out.set(bytes.subarray(44 + cut, 44 + dataSize), 44);
        const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
        outView.setUint32(4, 36 + keep, true);
        outView.setUint32(40, keep, true);
        return out;
    }

    function finishListening() {
        if (voice.phase !== "listening" || voice.capture == null) return;
        const session = voice.session;
        if (session == null) return;
        const live = voice.live;
        if (live == null || live.state !== "ready") return;
        const token = ++voice.token;
        const stopId = ++voice.stopSeq;
        voice.stopping = stopId;
        const startedAt = voice.captureStartedAt;
        const speechAt = voice.speechStartedAt > 0 ? voice.speechStartedAt : voice.bargeStartedAt;
        const capture = detachCapture();
        if (capture === null) return;
        resetUtterance();
        setPhase("transcribing");
        refresh();
        task.spawn(async () => {
            let wav: Uint8Array | null = null;
            try {
                wav = await capture.StopAsync();
            } catch (_) {
                wav = null;
            }
            if (voice.stopping === stopId) voice.stopping = 0;
            if (token !== voice.token || disposed) {
                if (!disposed) acquireCapture();
                return;
            }
            if (wav == null || typeof wav.length !== "number") {
                failVoice("error.capture");
                return;
            }
            if (speechAt > startedAt && startedAt > 0) {
                try {
                    wav = trimWavTail(wav, speechAt - startedAt);
                } catch (_) {}
            }
            acquireCapture();
            const filtered = VoiceInput.prepare(wav, voice.noiseFloor);
            if (filtered === null) {
                enterListening();
                refresh();
                return;
            }
            let text = "";
            try {
                text = await Hex.TranscribeAsync(filtered);
            } catch (_) {
                if (token !== voice.token || disposed) return;
                failVoice("error.hex");
                return;
            }
            if (token !== voice.token || disposed) return;
            text = typeof text === "string" ? text.trim() : "";
            if (text === "") {
                enterListening();
                refresh();
                return;
            }
            pushMessage(session, "user", text);
            activity.start(live);
            setPhase("thinking");
            refresh();
            const encoded = Server.EncodeUri(live.id);
            let prompt: ServerResponse | null = null;
            try {
                await live.barrier;
                if (token !== voice.token || disposed || live.state !== "ready") return;
                live.admission = liveRequest(live, "POST", "/prompt", { text });
                prompt = await live.admission;
            } catch (_) {
                prompt = null;
            }
            // A prompt may have been accepted while Stop's DELETE was already in flight.
            if (live.state !== "ready") {
                deleteLive(live);
                return;
            }
            if (token !== voice.token || disposed) return;
            if (prompt == null || !prompt.ok) {
                failVoice("error.generate");
                return;
            }
            const promptId = VoiceSession.admittedId(prompt.json);
            let waited: ServerResponse | null = null;
            try {
                waited = await Server.RequestAsync("POST", `/api/experimental/session/${encoded}/wait`, null, live.options);
            } catch (_) {
                waited = null;
            }
            if (token !== voice.token || disposed) return;
            if (waited == null || !waited.ok) {
                failVoice("error.generate");
                return;
            }
            let messages: ServerResponse | null = null;
            try {
                messages = await Server.RequestAsync(
                    "GET",
                    `/api/session/${encoded}/message?limit=200&order=desc`,
                    null,
                    live.options
                );
            } catch (_) {
                messages = null;
            }
            if (token !== voice.token || disposed) return;
            if (messages == null || !messages.ok) {
                failVoice("error.generate");
                return;
            }
            const reply = VoiceSession.reply(messages.json, promptId);
            activity.clear();
            if (reply === "") {
                failVoice("error.empty");
                return;
            }
            pushMessage(session, "assistant", reply);
            setPhase("speaking");
            refresh();
            const outcome = await speak(reply);
            if (token !== voice.token || disposed) return;
            if (outcome === "server") {
                failVoice("error.server");
                return;
            }
            if (outcome === "playback") {
                failVoice("error.playback");
                return;
            }
            if (outcome === "cancelled") {
                failVoice(null);
                return;
            }
            enterListening();
            refresh();
            if (voice.capture == null && voice.acquiringSeq === 0 && voice.retryTimer == null && voice.stopping === 0) {
                acquireCapture();
            }
        });
    }

    function handleCaptureStopped() {
        if (disposed || voice.session == null || voice.phase === "idle") return;
        if (voice.phase === "listening" && voice.heard && voice.capture != null) {
            finishListening();
            return;
        }
        discardCapture(detachCapture());
        resetUtterance();
        if (voice.phase === "listening") voice.listeningStartedAt = System.Now();
        if (voice.acquiringSeq === 0 && voice.retryTimer == null && voice.stopping === 0) acquireCapture();
    }

    function watchTick(now: number) {
        const session = voice.session;
        const live = voice.live;
        if (session == null || live == null) return false;
        const routed = Sessions.Routed();
        if (routed == null || routed.id !== session || routed.serverId !== live.options.server) {
            cancelVoice();
            return false;
        }
        if (voice.phase === "thinking") {
            const running = Sessions.Get(live.id, live.options.server);
            if (running != null && (running.status === "waiting-permission" || running.status === "waiting-question")) {
                failVoice("error.approval");
                return false;
            }
        }
        if (Layout.Narrow()) {
            if (now - voice.lastPing >= HEARTBEAT_MS) {
                voice.lastPing = now;
                refresh();
            }
            if (now - voice.seen > HEARTBEAT_STALE_MS) {
                cancelVoice();
                return false;
            }
        } else if (Layout.PanelState("voice", session) !== "visible") {
            cancelVoice();
            return false;
        }
        const capture = voice.capture;
        if (capture != null) {
            const staleLevel = voice.lastLevelAt > 0 && now - voice.lastLevelAt > CAPTURE_LEVEL_STALE_MS;
            if (!captureRecording(capture) || staleLevel) {
                handleCaptureStopped();
                return voice.phase !== "idle";
            }
        } else if (voice.acquiringSeq === 0 && voice.retryTimer == null && voice.stopping === 0) {
            acquireCapture();
        }
        return voice.phase !== "idle";
    }

    function energyTarget(now: number) {
        if (voice.phase === "idle") return 0;
        if (voice.phase === "speaking") {
            const t = (now - voice.phaseStartedAt) / 1000;
            return clamp01(
                0.46 + 0.24 * Math.sin(t * 8.3) + 0.16 * Math.sin(t * 13.7 + 1.1) + 0.1 * Math.sin(t * 4.6 + 0.4)
            );
        }
        if (voice.phase === "listening") {
            const level = Math.min(1, Math.sqrt(clamp01(voice.inputLevel)) * 1.45);
            return clamp01(0.06 + level * 0.94);
        }
        const t = (now - voice.phaseStartedAt) / 1000;
        return clamp01(0.09 + 0.03 * Math.sin(t * 2.6));
    }

    function tick() {
        tickHandle = null;
        if (disposed || voice.phase === "idle" || voice.session == null) {
            voice.energy = 0;
            return;
        }
        const now = System.Now();
        const target = energyTarget(now);
        const rate = target > voice.energy ? 0.55 : 0.24;
        voice.energy += (target - voice.energy) * rate;
        if (voice.energy < 0.001) voice.energy = 0;
        pulse.Fire();
        if (voice.phase === "listening" && voice.capture != null && voice.heard) {
            const last = voice.lastVoiceAt;
            if (
                (last > 0 && now - last >= SILENCE_MS) ||
                (voice.listeningStartedAt > 0 && now - voice.listeningStartedAt >= MAX_TURN_MS)
            ) {
                finishListening();
            }
        }
        if (now - voice.lastHealthAt >= WATCH_MS) {
            voice.lastHealthAt = now;
            watchTick(now);
        }
        if (!disposed && voice.session != null && tickHandle == null) {
            tickHandle = task.delay(TICK_SEC, tick);
        }
    }

    function startTick() {
        if (tickHandle != null) return;
        voice.lastHealthAt = 0;
        tickHandle = task.delay(TICK_SEC, tick);
    }

    function startLive(session: string) {
        if (disposed) return;
        resetVoice();
        stopAudio();
        const routed = Sessions.Routed();
        if (routed == null || routed.id !== session) return;
        const live: VoiceLive = {
            state: "creating",
            id: `ses_${System.RandomId()}`,
            options: { server: routed.serverId, directory: routed.directory, timeout: 300 },
            admission: null,
            barrier: Promise.resolve(),
        };
        voice.live = live;
        voice.session = session;
        voice.seen = System.Now();
        voice.lastPing = 0;
        voice.retries = 0;
        voice.noiseFloor = NOISE_INITIAL;
        voice.energy = 0;
        voice.token += 1;
        setPhase("starting");
        refresh();
        startTick();
        task.spawn(async () => {
            try {
                const result = await Server.RequestAsync("POST", "/api/session", {
                    id: live.id,
                    title: "Voice chat (temporary)",
                    agent: "build",
                    location: { directory: routed.directory },
                    ...(routed.providerId && routed.modelId ? {
                        model: { providerID: routed.providerId, id: routed.modelId, ...(routed.variant ? { variant: routed.variant } : {}) },
                    } : {}),
                    permissions: [
                        // Disabling execute keeps webfetch and namespaced session tools direct, even in full Code Mode.
                        { action: "execute", resource: "*", effect: "deny" },
                        ...["webfetch", "websearch", "subagent", "wait", "opencode_session_search", "opencode_session_read"]
                            .map((action) => ({ action, resource: "*", effect: "allow" })),
                    ],
                }, live.options);
                if (disposed || voice.live !== live || live.state !== "creating") {
                    deleteLive(live);
                    return;
                }
                if (!result.ok || VoiceSession.admittedId(result.json) !== live.id) {
                    failVoice("error.session");
                    return;
                }
                const instructions = await liveRequest(live, "POST", "/synthetic", {
                    text: VoiceSession.instructions(routed, live, Speech.engine),
                    resume: false,
                });
                if (disposed || voice.live !== live) {
                    deleteLive(live);
                    return;
                }
                if (!instructions.ok) {
                    failVoice("error.session");
                    return;
                }
                live.state = "ready";
                acquireCapture();
            } catch (_) {
                if (!disposed && voice.live === live) failVoice("error.session");
                else deleteLive(live);
            }
        });
    }

    function toggleVoice(session: string) {
        if (voice.session === session && voice.phase !== "idle") {
            if (voice.phase === "listening") finishListening();
            else cancelVoice();
            return;
        }
        if (voice.phase !== "idle") cancelVoice();
        stopAudio();
        startLive(session);
    }

    function stopVoice(session: string) {
        if (voice.session === session && voice.phase !== "idle") cancelVoice();
        else stopAudio();
    }

    function rendered(session: string) {
        if (voice.session === session) voice.seen = System.Now();
    }

    async function readAloud(text: string) {
        cancelVoice();
        const outcome = await speak(text);
        if (outcome === "server") Toast.Error(I18n.T("error.title"), I18n.T("error.server"));
        else if (outcome === "playback") Toast.Error(I18n.T("error.title"), I18n.T("error.playback"));
    }

    const env: VoicePanelEnv = {
        I18n,
        Theme,
        chats,
        saved,
        changed,
        energy: () => voice.energy,
        pulseVersion: () => pulse.Version(),
        phase: (session) => (voice.session === session ? voice.phase : "idle"),
        toggle: (session) => toggleVoice(session),
        stop: (session) => stopVoice(session),
        clear: (session) => {
            stopVoice(session);
            chats.Set(session, { messages: [] });
            refresh();
        },
        rendered,
        tools: (session) => voice.session === session ? activity.tools() : [],
        muted: activity.muted,
        toggleMuted: activity.toggleMuted,
    };

    Sessions.RoutedChanged.Connect(() => {
        cancelVoice();
    });

    ctx.Disposing.Connect(() => {
        disposed = true;
        cancelVoice();
        stopAudio();
    });

    ctx.AddSlot({
        id: "composer",
        at: "composer.trailing",
        render: (view, props) => {
            const session = props.sessionId;
            if (!session) return null;
            const phase = voice.session === session ? voice.phase : "idle";
            const active = phase !== "idle";
            const version = `${props.sessionId}:${phase}:${I18n.Locale().id}:${env.changed.Version()}`;
            return view.Memo("composer-voice", version, () =>
                ui.iconButton({
                    key: "voice-composer",
                    icon: "voice",
                    variant: "ghost-muted",
                    label: I18n.T("command.title"),
                    help: I18n.T("command.description"),
                    helpSide: "top",
                    pressed: active,
                    onPress: view.Handler(() => {
                        if (Layout.PanelState("voice", session) === "visible") toggleVoice(session);
                        else Layout.OpenPanel("voice", { sessionId: session });
                    }),
                })
            );
        },
    });

    ctx.AddSlot({
        id: "read-message",
        at: "session.message.actions",
        render: (view, props) => {
            const text = props.text;
            if (!text) return null;
            return view.Memo("read-message", `${props.messageId}:${text.length}:${I18n.Locale().id}`, () =>
                ui.iconButton({
                    icon: "volume",
                    label: I18n.T("read"),
                    help: I18n.T("read"),
                    helpSide: "top",
                    size: "small",
                    variant: "ghost-muted",
                    onPress: view.Handler(() => {
                        task.spawn(async () => {
                            await readAloud(text);
                        });
                    }),
                })
            );
        },
    });

    ctx.AddCommand({
        id: "voice",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        group: I18n.T("category.session"),
        section: "session",
        slash: { name: "voice" },
        requiresSession: true,
        run: () => {
            Layout.OpenPanel("voice");
            return null;
        },
    });

    ctx.AddPanel({
        id: "voice",
        title: I18n.T("panel.title"),
        description: I18n.T("panel.description"),
        icon: "voice",
        order: 60,
        width: 380,
        mobile: { title: I18n.T("panel.title"), order: 60, kind: "menu", icon: "voice" },
        onClose: (props) => {
            if (voice.session === props.sessionId) cancelVoice();
        },
        render: (view, props) => {
            rendered(props.sessionId);
            return getPanel().render(env, view, props);
        },
    });
});
