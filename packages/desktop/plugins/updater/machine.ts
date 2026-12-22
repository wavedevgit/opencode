// The update action this window asked for (`window-machine.ts`). The host's updater state says
// what the app is doing; this says what the window is doing about it, so a second request joins
// the first instead of showing a second "Checking…" toast and result.
// - `idle`: nothing asked; `issued` is the last attempt handed out.
// - `checking`: a check runs, with its toast, until it reports what it found.
// - `installing`: the install is being handed to the host.
// - `disposed`: the window let the updater go.

export type State = { status: "idle"; issued: number } | { status: "checking" | "installing"; attempt: number } | { status: "disposed" };
export type Event = { type: "disposed" } | { type: "action.requested"; available: boolean; action: "check" | "install" } | { type: "action.settled"; attempt: number };
export type Effect = { type: "toast-failed"; message?: string } | { type: "run"; action: "check" | "install"; attempt: number };

const initial: State = { status: "idle", issued: 0 };

function transition(state: State, event: Event): [State, Effect[]] {
    if (state.status === "disposed") {
        return [state, []];
    }
    if (event.type === "disposed") {
        return [{ status: "disposed" }, []];
    }
    if (event.type === "action.requested") {
        if (state.status === "installing") {
            return [state, []];
        }
        // No updater runs here: nothing can check or install.
        if (!event.available) {
            return [state, state.status === "idle" ? [{ type: "toast-failed" }] : []];
        }
        if (state.status === "checking" && event.action === "check") {
            return [state, []];
        }
        // An install asked for during a check takes over; the check's answer settles nothing.
        const attempt = (state.status === "idle" ? state.issued : state.attempt) + 1;
        const next: State =
            event.action === "check"
                ? { status: "checking", attempt }
                : { status: "installing", attempt };
        return [next, [{ type: "run", action: event.action, attempt }]];
    }
    if (state.status === "idle" || event.attempt !== state.attempt) {
        return [state, []];
    }
    return [{ status: "idle", issued: state.attempt }, []];
};

const machine = { initial, transition };
export type UpdaterMachine = typeof machine;
module.exports = machine;
