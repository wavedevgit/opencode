export type Result = { value?: boolean | null; error?: string | null };
export type Payload = { enabled: boolean; restart?: boolean } | null;
export type Pairing = {
    screenActive: boolean;
    results: Record<string, Result>;
    request(kind: string, payload: Payload): number;
};
