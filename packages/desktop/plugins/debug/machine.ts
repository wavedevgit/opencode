// Capture heap snapshots (`heap-machine.ts`): one capture at a time, each with its attempt; the
// command is off while one runs. And the bar's FOCUS toggle (`focus-machine.ts`). Each step
// returns the effects to run.

export type HeapState = { status: "idle" | "capturing"; attempt: number };
export type HeapEvent = { type: "requested" } | { type: "settled"; attempt: number; path?: string; error?: string };
type HeapEffect = { type: "toast-loading" | "toast-failed" } | { type: "capture"; attempt: number } | { type: "toast-partial" | "toast-saved"; path: string };
export type FocusState = { status: "idle"; attempt: number; enabled: boolean } | { status: "changing"; attempt: number; target: boolean; desired: boolean } | { status: "disposed" };
export type FocusEvent = { type: "toggle" } | { type: "disposed" } | { type: "set.succeeded" | "set.failed"; attempt: number };
type FocusEffect = { type: "set"; attempt: number; enabled: boolean } | { type: "reset" | "notify-failed" };

const idle: HeapState = { status: "idle", attempt: 0 };

function heap(state: HeapState, event: HeapEvent): [HeapState, HeapEffect[]] {
    if (event.type === "requested") {
        if (state.status === "capturing") {
            return [state, []];
        }
        const attempt = state.attempt + 1;
        return [
            { status: "capturing", attempt },
            [
                { type: "toast-loading" },
                { type: "capture", attempt },
            ],
        ];
    }
    if (state.status !== "capturing" || state.attempt !== event.attempt) {
        return [state, []];
    }
    const idle: HeapState = { status: "idle", attempt: state.attempt };
    if (event.path == null) {
        return [idle, [{ type: "toast-failed" }]];
    }
    if (event.error) {
        return [idle, [{ type: "toast-partial", path: event.path }]];
    }
    return [idle, [{ type: "toast-saved", path: event.path }]];
};

// The bar's FOCUS toggle (`focus-machine.ts`). `changing` waits for the host to apply `target`;
// `desired` is the user's latest click, so a click while the call runs flips it, and the
// follow-up call starts once this one settles. `attempt` fences call results.
const focusIdle: FocusState = { status: "idle", attempt: 0, enabled: false };

function start(attempt: number, enabled: boolean): [FocusState, FocusEffect[]] {
    return [
        { status: "changing", attempt, target: enabled, desired: enabled },
        [{ type: "set", attempt, enabled }],
    ];
}

function focus(state: FocusState, event: FocusEvent): [FocusState, FocusEffect[]] {
    if (state.status === "disposed") {
        return [state, []];
    }
    if (event.type === "toggle") {
        if (state.status === "idle") {
            return start(state.attempt + 1, !state.enabled);
        }
        return [
            { status: "changing", attempt: state.attempt, target: state.target, desired: !state.desired },
            [],
        ];
    }
    if (event.type === "disposed") {
        // The host may still turn it on for a call in flight, so going away always asks to turn it off.
        const on = state.status === "idle" ? state.enabled : state.target;
        return [{ status: "disposed" }, on ? [{ type: "reset" }] : []];
    }
    if (state.status !== "changing" || state.attempt !== event.attempt) {
        return [state, []];
    }
    if (event.type === "set.succeeded") {
        if (state.desired !== state.target) {
            return start(state.attempt + 1, state.desired);
        }
        return [{ status: "idle", attempt: state.attempt, enabled: state.target }, []];
    }
    // A user who already clicked back has what they asked for.
    return [
        { status: "idle", attempt: state.attempt, enabled: !state.target },
        state.desired === state.target ? [{ type: "notify-failed" }] : [],
    ];
};

// `isFocusToggleActive`: the user's latest choice, ahead of the host confirming it.
function focusActive(state: FocusState) {
    if (state.status === "changing") {
        return state.desired;
    }
    return state.status === "idle" && state.enabled;
};

const machine = { idle, heap, focusIdle, focus, focusActive };
export type DebugMachine = typeof machine;
module.exports = machine;
