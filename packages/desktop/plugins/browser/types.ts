export interface Visit {
    url: string;
    title: string;
    icon?: string;
    count?: number;
    typed?: number;
    last?: number;
    score?: number;
    completion?: string;
}

export interface Epoch {
    url: string;
    loading: boolean;
    settled: number;
    followed: number;
    rejected: number;
    moved: number;
}

export type AddressRow = { type: "page"; page: Visit; url: string }
    | { type: "search" | "address"; text: string; url: string };
export type AddressList = { type: "following" | "closed" }
    | { type: "held"; rows: AddressRow[]; line: number };
export interface AddressEditing {
    status: "editing";
    tab: string;
    text: string;
    typed: boolean;
    list: AddressList;
    answer: Visit[];
    completing: boolean;
}
export type AddressEdit = { status: "rest" } | AddressEditing;
export interface AddressState {
    asked: number;
    edit: AddressEdit;
    holds: Record<string, { text: string; followed: number; rejected: number; moved: number }>;
}
export type AddressEvent =
    | { type: "focused" | "submitted" | "page.followed"; tab: string; epoch: Epoch; visits?: Visit[] }
    | { type: "blurred" }
    | { type: "input"; value: string; deleting: boolean; visits: Visit[] }
    | { type: "answered"; attempt: number; pages: Visit[]; visits: Visit[] }
    | { type: "forget"; url?: string; visits: Visit[] }
    | { type: "key"; key: string; epoch: Epoch; visits: Visit[] }
    | { type: "navigated"; tab: string; url: string; epoch: Epoch };
export type AddressEffect =
    | { type: "select" | "blur" | "prepare" }
    | { type: "select-completion"; start: number }
    | { type: "set-text"; text: string }
    | { type: "ask"; attempt: number; query: string }
    | { type: "forget"; url: string }
    | { type: "navigate"; tab: string; url: string; typed: boolean };

export type ToolbarState = { status: "following" } | { status: "selected"; tab: string };
export type SiteState = { attempt: number; detailed: boolean } & (
    { status: "closed" | "loading" | "clearing" | "failed" } | { status: "ready"; cookies: number }
);
export type SiteEffect = { type: "load" | "clear" | "clear-cache"; attempt: number }
    | { type: "notify-clear-failed" };
export type SiteEvent = { type: "opened" | "closed" | "retry" | "clear.clicked" | "clear-cache.clicked" }
    | { type: "details"; shown: boolean }
    | { type: "load.succeeded"; attempt: number; cookies: number }
    | { type: "load.failed" | "clear.succeeded" | "clear.failed"; attempt: number }
    | { type: "timeout"; phase: "loading" | "clearing"; attempt: number };

export interface ImportResult {
    imported?: number;
    failed?: number;
    protected?: number;
    error?: string;
}

export interface ExtensionAction {
    id: string;
    name: string;
    icon?: string;
    popup?: string;
    options?: string;
    badge?: string;
    title?: string;
    enabled?: boolean;
    badgeColor?: string;
    badgeTextColor?: string;
}

// These optional APIs predate the generated contract; keep callers' capability checks.
export interface CompatibleTab extends BrowserTab {
    IsPrivate?(): boolean;
    Favicon?(): string;
    Unnamed?(): boolean;
    Audio?(): "none" | "playing" | "muted";
    Asking?(): boolean;
    Unseen?(): boolean;
    Heard?(): boolean;
    Mute?(): void;
    Unmute?(): void;
    Reveal?(): void;
    ClearCacheAsync?(): Promise<void>;
}
export interface AddressSelection {
    focused: boolean;
    composing: boolean;
    pasted?: boolean;
    start: number;
    end: number;
    len: number;
}
export interface CompatibleBrowser extends BrowserService {
    Get(id: string): CompatibleTab | null;
    Tabs(sessionId?: string): CompatibleTab[];
    Active(sessionId: string): CompatibleTab | null;
    Selected(sessionId?: string): CompatibleTab | null;
    Focused(): CompatibleTab | null;
    OpenAsync(spec: BrowserOpenSpec): Promise<CompatibleTab | null>;
    Engine(): BrowserEngine & { find?: boolean };
    HistoryAdopt?(visits: Visit[]): void;
    HistoryPrepare?(): void;
    HistorySearch?(query: string, limit: number): Visit[];
    HistoryForget?(url: string): void;
    HistoryVisit?(url: string, title: string, typed: boolean, tab: string): void;
    HistoryRetitle?(url: string, title: string, tab: string): void;
    HistoryClear?(): boolean;
    SetAddressSelection?(start: number, end: number): void;
    AddressSelection?(): AddressSelection;
    AddressSelectionChanged?: Signal<[AddressSelection]>;
    SetSiteDetailed?(detailed: boolean): void;
    SiteBack?: Signal<[]>;
    ExtAvailable?(): boolean;
    ExtActions?(stored: unknown[]): ExtensionAction[];
    ExtClick?(id: string, tabId: string, options: string): void;
    ExtSync?(stored: unknown[], discover: boolean): void;
    ShareSignIns?(): boolean;
    SetShareSignIns?(enabled: boolean): void;
    ImportCookieFileAsync?(): Promise<ImportResult>;
    ImportSignInsAsync?(browser: string, profile: string, sites?: string[]): Promise<ImportResult>;
    ImportSite?: Signal<[{ tab: string; site?: string; choose?: boolean }]>;
}

export interface CompatibleWorkspace extends WorkspaceService {
    OpenFileSource?(sessionId: string, path: string): void;
}

export type FindState = { query: string } & (
    { status: "closed" | "editing" }
    | { status: "searching"; id: number }
    | { status: "found"; active: number; total: number }
);
export type FindEvent = { type: "open" | "close" }
    | { type: "query"; query: string }
    | { type: "issued"; id: number }
    | { type: "result"; id: number; active: number; total: number; finalUpdate: boolean };

export interface RefusalNotice {
    token: string;
    origin: string;
    text: string;
    target: string | null;
    action: "open" | "copy" | null;
    shownAtMs: number;
}

export interface BrowserSource {
    id: string;
    name: string;
    engine?: string;
    profiles: { id: string; name: string }[];
}
export interface ExtensionChoice {
    sourceId: string;
    sourceName: string;
    profileId: string;
    profileName: string;
    multiProfile: boolean;
}
export interface ExtensionCompatibility {
    level: "supported" | "partial" | "unsupported";
    cause?: string;
    missing?: string[];
}
export interface ExtensionReview {
    token: string;
    name: string;
    version?: string;
    icon?: string;
    source?: string;
    replaces?: string;
    unsupported?: boolean;
    grants?: { access?: string[]; permissions?: string[]; externally_connectable?: string[]; web_accessible_resources?: string[] };
    sites?: string[];
    added?: { access?: string[]; hosts?: string[]; permissions?: string[] };
    compatibility?: ExtensionCompatibility;
}
