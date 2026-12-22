export type VoicePhase = "idle" | "starting" | "listening" | "transcribing" | "thinking" | "speaking";

export type VoiceMessage = { id: string; role: "user" | "assistant"; text: string };

export type VoiceLive = {
    state: "creating" | "ready" | "closing" | "closed";
    id: string;
    options: ServerRequestOptions & { server: string };
    admission: Promise<ServerResponse> | null;
    barrier: Promise<void>;
};

export type VoiceState = {
    phase: VoicePhase;
    session: string | null;
    live: VoiceLive | null;
    capture: AudioCaptureHandle | null;
    captureConn: Connection | null;
    retryTimer: TaskHandle | null;
    heard: boolean;
    token: number;
    captureSeq: number;
    acquiringSeq: number;
    stopping: number;
    stopSeq: number;
    captureStartedAt: number;
    phaseStartedAt: number;
    retries: number;
    energy: number;
    inputLevel: number;
    lastLevelAt: number;
    highFrames: number;
    highStartedAt: number;
    speechStartedAt: number;
    lastVoiceAt: number;
    listeningStartedAt: number;
    bargeFrames: number;
    bargeStartedAt: number;
    noiseFloor: number;
    seen: number;
    lastPing: number;
    lastHealthAt: number;
};

export type VoicePanelEnv = {
    I18n: I18nService;
    Theme: ThemeService;
    chats: SessionStoreValue<{ messages: VoiceMessage[] }>;
    saved(session: string): VoiceMessage[];
    changed: ScriptSignal;
    energy(): number;
    pulseVersion(): number;
    phase(session: string): VoicePhase;
    toggle(session: string): void;
    stop(session: string): void;
    clear(session: string): void;
    rendered(session: string): void;
    tools(session: string): VoiceTool[];
    muted(): boolean;
    toggleMuted(): void;
};

export type VoiceTool = { id: string; name: string; phase: "preparing" | "running" | "done" | "failed" };

export type VoiceActivityModule = {
    create(Server: ServerService, Audio: AudioService, changed: () => void, audible: () => boolean): {
        start(live: VoiceLive): void;
        clear(): void;
        tools(): VoiceTool[];
        muted(): boolean;
        sounding(): boolean;
        toggleMuted(): void;
    };
};

export type VoicePanel = {
    render(env: VoicePanelEnv, view: View, props: PanelProps): UiNode;
};

export type SpeechEngine = {
    url: string;
    model: string;
    voice: string;
    response_format: "wav";
};

export type SpeechResult = "done" | "cancelled" | "server" | "playback";

export type VoiceInputModule = {
    prepare(wav: Uint8Array, noiseFloor: number): Uint8Array | null;
};

export type SpeechModule = {
    engine: SpeechEngine;
    create(Audio: AudioService, Http: HttpService): {
        stop(): void;
        speak(text: string): Promise<SpeechResult>;
    };
};

export type VoiceSessionModule = {
    instructions(session: Session, voice: VoiceLive, engine: SpeechEngine): string;
    admittedId(json: unknown): string;
    reply(json: unknown, promptId: string): string;
};
