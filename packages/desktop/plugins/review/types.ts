export type ReviewSource = { mode?: DiffSource; file?: string };
export type ChangeKinds = Record<string, "add" | "del" | "mix">;
export type ReviewCache = {
    treeVersion: number;
    filesVersion: number | null;
    files: DiffFile[] | null;
    kinds: ChangeKinds;
    marks: ChangeKinds;
    order: string[];
};
export type ReviewEnv = {
    I18n: I18nService;
    Diff: DiffService;
    Layout: LayoutService;
    Menu: MenuService;
    Theme: ThemeService;
    menuTrigger: boolean;
    routedId: string | null;
    docs: Record<string, DiffDocument>;
    docOrder: string[];
    cache: Record<string, ReviewCache>;
    filter: Editor;
    style: StoreValue<{ diffStyle: DiffMode }>;
    expand: StoreValue<{ expandMode: string }>;
    source: SessionStoreValue<ReviewSource>;
    _disabledArrowKey?: string;
    _disabledArrowHex?: HexColor;
};
