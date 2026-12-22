// Usage dialog state machine (`usage/machine.ts`): `loading`, `refreshing` (shows cached limits
// while the fresh read runs), `ready`, `signed-out`, and `failed`. Every in-flight read and its
// 15 s timeout carry an attempt number so stale answers are dropped.

import type { Info, Model } from "./limits";
export type Load = { status: "loading"; attempt: number } | { status: "refreshing"; attempt: number; info: Info } | { status: "ready"; info: Info } | { status: "signed-out" | "failed" };
export type State = { directory: string; model: Model | null; credits: boolean; load: Load; issued: number };
export type Event = { type: "retry" } | { type: "loaded"; attempt: number; info: Info | null } | { type: "failed" | "timed-out"; attempt: number };

// `USAGE_LOAD_TIMEOUT_MS`: seconds before a pending limits read times out.
const TIMEOUT_S = 15;

function beginLoad(open: State, cached: Info | null) {
    const attempt = open.issued + 1;
    open.issued = attempt;
    if (cached != null) {
        open.load = { status: "refreshing", attempt, info: cached };
    } else {
        open.load = { status: "loading", attempt };
    }
    return { type: "sync", attempt };
}

function open(directory: string, model: Model | null, credits: boolean, cached: Info | null): [State, { type: string; attempt: number }] {
    const state: State = {
        directory,
        model,
        credits,
        load: { status: "failed" },
        issued: 0,
    };
    const effect = beginLoad(state, cached);
    return [state, effect];
};

// `transitionUsageDialog`.
function step(open: State, event: Event) {
    const waiting =
        open.load.status === "loading" || open.load.status === "refreshing" ? open.load.attempt : null;

    if (event.type === "retry") {
        if (open.load.status === "failed") {
            return beginLoad(open, null);
        }
        return null;
    }

    if (waiting !== event.attempt) {
        return null;
    }

    if (event.type === "loaded") {
        if (event.info != null) {
            open.load = { status: "ready", info: event.info };
        } else {
            open.load = { status: "signed-out" };
        }
        return null;
    }

    if (event.type === "failed" || event.type === "timed-out") {
        open.load = { status: "failed" };
        return null;
    }

    return null;
};

const machine = { TIMEOUT_S, open, step };
export type UsageMachine = typeof machine;
module.exports = machine;
