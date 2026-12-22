// Remote access as Desktop's main process changes it (`main-machine.ts`): the background
// service's setting, read and written through `opencode service`, one command at a time. A
// change restarts the service, so its steps run as one job and no read lands between them. A
// change first reads the setting, so one that already matches restarts nothing, unless the
// caller asks for the restart a tunnel that never connected needs. `step` changes the state and
// returns the effects; `call` is the window's request id each job answers.

export type Request = { kind: "get-remote" } | { kind: "set-remote"; enabled: boolean; restart: boolean };
type Job = { call: number; request: Request };
type Active = { attempt: number; call: number } & (
    { step: "reading"; request: Extract<Request, { kind: "get-remote" }> }
    | { step: "checking" | "setting" | "starting"; request: Extract<Request, { kind: "set-remote" }> }
);
export type State = { status: "disposed" } | { status: "open"; issued: number; active: Active | null; pending: Job[] };
type Open = Extract<State, { status: "open" }>;
export type Event = { type: "requested"; call: number; request: Request }
    | { type: "disposed" }
    | { type: "failed"; attempt: number; message: string }
    | { type: "succeeded"; attempt: number; stdout: string };
export type Effect = { type: "exec"; attempt: number; args: string[]; timeout: number }
    | { type: "reject"; call: number; message: string }
    | { type: "resolve"; call: number; value?: boolean };

// Ceiling for `opencode service get remote`. Every command has one, so a hung command never
// holds the queue.
const READ_TIMEOUT = 20;
// `opencode service set remote`, which creates the tunnel the first time it turns on.
const SET_TIMEOUT = 180;
// `opencode service start`, after a change.
const START_TIMEOUT = 60;

const STOPPED = "Pairing stopped";

function create(): State {
    return { status: "open", issued: 0, active: null, pending: [] };
};

function exec(s: Open, active: Active, args: string[], timeout: number, effects: Effect[]) {
    s.issued += 1;
    active.attempt = s.issued;
    s.active = active;
    effects.push({ type: "exec", attempt: active.attempt, args, timeout });
}

function setArgs(enabled: boolean) {
    return ["set", "remote", enabled ? "true" : "false"];
}

// Starts the next pending job once none runs.
function advance(s: Open, effects: Effect[]) {
    const head = s.pending[0];
    if (s.active || !head) {
        return effects;
    }
    s.pending.shift();
    const request = head.request;
    if (request.kind === "get-remote") {
        exec(
            s,
            { attempt: 0, call: head.call, request, step: "reading" },
            ["get", "remote"],
            service.READ_TIMEOUT,
            effects
        );
    } else if (request.restart) {
        exec(
            s,
            { attempt: 0, call: head.call, request, step: "setting" },
            setArgs(request.enabled),
            service.SET_TIMEOUT,
            effects
        );
    } else {
        exec(
            s,
            { attempt: 0, call: head.call, request, step: "checking" },
            ["get", "remote"],
            service.READ_TIMEOUT,
            effects
        );
    }
    return effects;
}

function step(state: State, e: Event): Effect[] {
    if (state.status === "disposed") {
        if (e.type === "requested") {
            return [{ type: "reject", call: e.call, message: STOPPED }];
        }
        return [];
    }
    if (e.type === "disposed") {
        const effects: Effect[] = [];
        if (state.active) {
            effects.push({ type: "reject", call: state.active.call, message: STOPPED });
        }
        for (const item of state.pending) {
            effects.push({ type: "reject", call: item.call, message: STOPPED });
        }
        for (const k of Object.keys(state)) {
            delete state[k];
        }
        Object.assign(state, { status: "disposed" } satisfies State);
        return effects;
    }
    if (e.type === "requested") {
        state.pending.push({ call: e.call, request: e.request });
        return advance(state, []);
    }
    const active = state.active;
    if (!active || active.attempt !== e.attempt) {
        return [];
    }
    state.active = null;
    if (e.type === "failed") {
        return advance(state, [{ type: "reject", call: active.call, message: e.message }]);
    }
    const stdout = e.stdout;
    if (active.step === "reading") {
        return advance(state, [{ type: "resolve", call: active.call, value: stdout === "true" }]);
    } else if (active.step === "checking") {
        const request = active.request;
        if ((stdout === "true") === request.enabled) {
            return advance(state, [{ type: "resolve", call: active.call }]);
        }
        const effects: Effect[] = [];
        exec(
            state,
            { attempt: 0, call: active.call, request, step: "setting" },
            setArgs(request.enabled),
            service.SET_TIMEOUT,
            effects
        );
        return effects;
    } else if (active.step === "setting") {
        const request = active.request;
        // Changing the setting stops the service; starting it brings it back, with the tunnel
        // when remote access is on.
        const effects: Effect[] = [];
        exec(
            state,
            { attempt: 0, call: active.call, request, step: "starting" },
            ["start"],
            service.START_TIMEOUT,
            effects
        );
        return effects;
    }
    return advance(state, [{ type: "resolve", call: active.call }]);
};

const service = { READ_TIMEOUT, SET_TIMEOUT, START_TIMEOUT, create, step };
export type Service = typeof service;
module.exports = service;
