type ChangeKinds = Record<string, "add" | "del" | "mix">;
export type FileEnv = {
    I18n: I18nService;
    Layout: LayoutService;
    Workspace: WorkspaceService;
    Diff: DiffService;
    changes: Live<{ kinds(session: string): ChangeKinds; kindsVersion?(session: string): number }>;
    filter: Editor;
    diffOrder?: string[];
    diffVer?: number;
    diffCache?: Record<string, {
        ver: number;
        files: { path: string; status: string }[];
        kinds: ChangeKinds | null;
    }>;
};
