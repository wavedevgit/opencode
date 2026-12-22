import type { ConfigState, McpState } from "./machine";
import type { SignInState } from "./signin";

export type Service = "mcp" | "plugins" | "skills";
export type Item = { name: string; status?: string | null; error?: string | null; integrationID?: string | null; path?: string | null };
export type Load = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; items: Item[] };
export type DetailsState = {
    opens: number;
    parsed: Record<string, { generation: number; items: Item[] }>;
    dirOrder: string[];
    actions: Record<string, ConfigState>;
};
export type CurrentSignIn = {
    name: string; directory: string; integrationID: string; attemptID: string;
    state: SignInState; deadline: TaskHandle | null; poll: TaskHandle | null;
    submit: TaskHandle | null; sync: TaskHandle | null;
};
export type McpEnv = {
    Server: ServerService; System: SystemService; Dialog: DialogService; I18n: I18nService;
    Toast: ToastService; editor: Editor; states: Record<string, McpState>;
    signIn: { current: CurrentSignIn | null };
    location(directory: string): string;
    servers(json: unknown): Item[];
    invalidate(): void; isRouteSettled(): boolean; redraw(): void;
};
export type Env = {
    Server: ServerService; Servers: ServersService; I18n: I18nService; Popover: PopoverService;
    Layout: LayoutService; Links: LinksService; Commands: CommandsService;
    System: SystemService; Toast: ToastService; state: DetailsState; mcp: McpEnv;
    isRouteSettled(): boolean; redraw(): void;
};
export type Placement = { kind: "flyout" } | { kind: "drawer"; compact: boolean };
