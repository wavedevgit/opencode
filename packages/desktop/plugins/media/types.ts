export type MediaKind = "image" | "video" | "audio" | "document";
export type MediaTurn = { id: string; messages: Set<string> };
export type MediaState = {
    server: string;
    session: string;
    turn: MediaTurn | null;
    filter: MediaKind | "all";
    cursors: (string | number)[];
    group: boolean;
    revision: number;
};
export type Asset = {
    id: string;
    key: string;
    type: MediaKind;
    source: string;
    messageID: string;
    environmentID: string;
    blobID?: string;
    path?: string;
    name?: string;
    mime: string;
    bytes?: number;
    time: { created: number };
};
export type MediaFile = { name: string; path: string | null; src: string | null };
export type MediaResource = {
    status?: ResourceStatus;
    json?: { data: Asset[]; counts: Partial<Record<MediaKind, number>>; cursor: { next: string | number | null } };
};
export type MediaEnv = {
    state: MediaState;
    Server: ServerService;
    I18n: I18nService;
    changed: { Fire(): void };
    reset(): void;
    page(session: string, filter: string, cursor?: string | number, turn?: MediaTurn): MediaResource;
    total(counts: Partial<Record<MediaKind, number>>): number;
    kinds: MediaKind[];
    Dialog: DialogService;
    Workspace: WorkspaceService;
    Timeline: TimelineService;
    Images: ImagesService;
};
