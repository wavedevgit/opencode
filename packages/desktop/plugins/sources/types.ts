import type { Sources } from "./turn";

export type SourcesEnv = {
    Sessions: SessionsService;
    Server: ServerService;
    Links: LinksService;
    I18n: I18nService;
    Theme: ThemeService;
    Images: ImagesService;
    Diagnostics: DiagnosticsService;
    state: {
        expand: Record<string, "open">;
        expandOrder: string[];
        parsed: Record<string, { key: string; session: string; result: Sources }>;
        parsedOrder: string[];
        sessionOrder: string[];
    };
    refresh(): void;
};
