// The window's side of Add WSL server: the dialog machine (Desktop's `dialog-machine.ts`: which
// view shows, and the call to the app half it waits for, claimed on the click so the dialog is
// busy before the app half's state says so) and the probe machine (`probe-machine.ts`: the
// probes the dialog runs for what it shows, one at a time; a failed one runs again only once the
// user asks to check again), and the controller that runs their effects as requests to the app
// half's `wsl` contract.

const model = require("./model");

type Action = { kind: "install-wsl" | "refresh-distros"; distro?: never } | { kind: "install-opencode" | "add-server" | "install-distro"; distro: string };
type Selection = { issued: number; selectedDistro: string | null };
type State =
    | (Selection & { status: "main" })
    | (Selection & { status: "completed" })
    | (Selection & { status: "main-running"; attempt: number; op: Action })
    | (Selection & { status: "catalog"; catalogTarget: string | null })
    | (Selection & { status: "catalog-installing"; catalogTarget: string; attempt: number; distro: string })
    | { status: "disposed"; issued: number };
type Plan = { kind: "auto"; key: string; action: "probeRuntime" | "refreshDistros" } | { kind: "addable"; key: string; distros: string[] };
type ProbeBase = { issued: number; completed: string | null; failed: Record<string, boolean> };
type ProbeState = (ProbeBase & { status: "idle" }) | (ProbeBase & { status: "disposed" }) | (ProbeBase & { status: "running"; attempt: number; command: Plan });
type Effect =
    | { type: "probes.reset" | "dialog.close" }
    | { type: "action.abort" | "probe.abort"; attempt: number }
    | { type: "toast.error" | "probe.error"; cause?: string }
    | { type: "action.run"; attempt: number; action: Action; timeout: number }
    | { type: "probe.run"; attempt: number; command: Plan; timeout: number };
type Event =
    | { type: "disposed" }
    | { type: "distro.selected" | "catalog.target.changed"; distro: string }
    | { type: "catalog.opened"; defaultTarget: string | null; busy: boolean }
    | { type: "catalog.closed" | "wsl.install.requested" | "distros.refresh.requested"; busy: boolean }
    | { type: "primary.requested"; distro: string | null; action: "add" | "install-opencode" | null; disabled: boolean }
    | { type: "catalog.install.requested"; distro: string | null; busy: boolean }
    | { type: "availability.changed"; available: boolean }
    | { type: "action.succeeded" | "action.failed"; attempt: number; cause?: string };
type ProbeInput = { available: boolean; busy: boolean; plan: Plan | null };
type ProbeEvent = { type: "disposed" } | { type: "reset" } | ({ type: "synced" } & ProbeInput) | ({ type: "probe.succeeded" | "probe.failed"; attempt: number; cause?: string } & ProbeInput);

const dialog = { initial, transition, probesInitial, probeTransition, controller };

// Ceiling for the dialog's quick calls, above the app half's 20 s `wsl.exe` timeout.
const ACTION_TIMEOUT = 60;
// Ceiling for the install calls: the app half stops an install after 15 minutes, and a distro
// install then lists and probes for up to another minute.
const INSTALL_TIMEOUT = 17 * 60;
// Ceiling for one probe call.
const PROBE_TIMEOUT = 60;

function initial(): State {
    return { status: "main", issued: 0, selectedDistro: null };
};

function run(s: Selection, op: Action, timeout: number, before: Effect[]): [State, Effect[]] {
    const attempt = s.issued + 1;
    const effects = before.slice();
    effects.push({ type: "action.run", attempt, action: op, timeout });
    return [{ status: "main-running", issued: attempt, selectedDistro: s.selectedDistro, attempt, op }, effects];
}

// One step of the dialog machine (`transitionWslDialog`).
function transition(s: State, e: Event): [State, Effect[]] {
    if (s.status === "disposed") {
        return [s, []];
    }
    if (e.type === "disposed") {
        const effects: Effect[] =
            s.status === "main-running" || s.status === "catalog-installing"
                ? [{ type: "action.abort", attempt: s.attempt }]
                : [];
        return [{ status: "disposed", issued: s.issued }, effects];
    }
    if (s.status === "main") {
        if (e.type === "distro.selected") {
            if (s.selectedDistro === e.distro) {
                return [s, []];
            }
            return [{ status: "main", issued: s.issued, selectedDistro: e.distro }, []];
        }
        if (e.type === "catalog.opened" && !e.busy) {
            return [{ status: "catalog", issued: s.issued, selectedDistro: s.selectedDistro, catalogTarget: e.defaultTarget }, []];
        }
        if (e.type === "wsl.install.requested" && !e.busy) {
            return run(s, { kind: "install-wsl" }, INSTALL_TIMEOUT, []);
        }
        if (e.type === "distros.refresh.requested" && !e.busy) {
            return run(s, { kind: "refresh-distros" }, ACTION_TIMEOUT, [{ type: "probes.reset" }]);
        }
        if (e.type === "primary.requested" && !e.disabled && e.distro && e.action) {
            if (e.action === "install-opencode") {
                return run(s, { kind: "install-opencode", distro: e.distro }, INSTALL_TIMEOUT, []);
            }
            return run(s, { kind: "add-server", distro: e.distro }, ACTION_TIMEOUT, []);
        }
        return [s, []];
    }
    if (s.status === "catalog") {
        if (e.type === "catalog.closed" && !e.busy) {
            return [{ status: "main", issued: s.issued, selectedDistro: s.selectedDistro }, [{ type: "probes.reset" }]];
        }
        if (e.type === "catalog.target.changed") {
            if (s.catalogTarget === e.distro) {
                return [s, []];
            }
            return [{ status: "catalog", issued: s.issued, selectedDistro: s.selectedDistro, catalogTarget: e.distro }, []];
        }
        if (e.type === "catalog.install.requested" && !e.busy && e.distro) {
            const attempt = s.issued + 1;
            return [
                {
                    status: "catalog-installing",
                    issued: attempt,
                    selectedDistro: s.selectedDistro,
                    catalogTarget: e.distro,
                    attempt,
                    distro: e.distro,
                },
                [
                    { type: "probes.reset" },
                    { type: "action.run", attempt, action: { kind: "install-distro", distro: e.distro }, timeout: INSTALL_TIMEOUT },
                ],
            ];
        }
        return [s, []];
    }
    if (s.status === "completed") {
        return [s, []];
    }
    // A running call ends in its own view: an installed distro returns to the list, a failed
    // install stays in the catalog.
    const settledState: State =
        s.status === "main-running"
            ? { status: "main", issued: s.issued, selectedDistro: s.selectedDistro }
            : { status: "catalog", issued: s.issued, selectedDistro: s.selectedDistro, catalogTarget: s.catalogTarget };
    // The app half going away answers the call itself: the dialog shows WSL as unavailable,
    // without a toast.
    if (e.type === "availability.changed") {
        if (e.available) {
            return [s, []];
        }
        return [settledState, [{ type: "action.abort", attempt: s.attempt }]];
    }
    if ((e.type !== "action.succeeded" && e.type !== "action.failed") || e.attempt !== s.attempt) {
        return [s, []];
    }
    const abort: Effect = { type: "action.abort", attempt: e.attempt };
    if (e.type === "action.failed") {
        return [settledState, [abort, { type: "toast.error", cause: e.cause }]];
    }
    if (s.status === "catalog-installing") {
        return [{ status: "main", issued: s.issued, selectedDistro: s.selectedDistro }, [abort]];
    }
    if (s.op.kind === "add-server") {
        return [{ status: "completed", issued: s.issued, selectedDistro: s.selectedDistro }, [abort, { type: "dialog.close" }]];
    }
    return [settledState, [abort]];
};

function probesInitial(): ProbeState {
    return { status: "idle", issued: 0, completed: null, failed: {} };
};

function empty(t) {
    return Object.keys(t).length === 0;
}

function schedule(previous: ProbeState | null, issued: number, completed: string | null, failed: Record<string, boolean>, input: ProbeInput): [ProbeState, Effect[]] {
    if (!input.available) {
        if (previous && previous.completed == null && empty(previous.failed)) {
            return [previous, []];
        }
        return [{ status: "idle", issued, completed: null, failed: {} }, []];
    }
    const plan = input.plan;
    const held = completed != null && (input.busy || (plan && plan.key === completed)) ? completed : null;
    if (!plan || plan.key === held || failed[plan.key]) {
        if (previous && previous.completed === held && previous.failed === failed) {
            return [previous, []];
        }
        return [{ status: "idle", issued, completed: held, failed }, []];
    }
    const attempt = issued + 1;
    return [
        { status: "running", issued: attempt, attempt, command: plan, completed: null, failed },
        [{ type: "probe.run", attempt, command: plan, timeout: PROBE_TIMEOUT }],
    ];
}

// One step of the probe machine (`transitionWslProbes`).
function probeTransition(s: ProbeState, e: ProbeEvent): [ProbeState, Effect[]] {
    if (s.status === "disposed") {
        return [s, []];
    }
    if (e.type === "disposed") {
        return [
            { status: "disposed", issued: s.issued, completed: null, failed: {} },
            s.status === "running" ? [{ type: "probe.abort", attempt: s.attempt }] : [],
        ];
    }
    // Only the user asking to check again clears failures; the next state plans again.
    if (e.type === "reset") {
        if (empty(s.failed)) {
            return [s, []];
        }
        return [{ ...s, failed: {} }, []];
    }
    if (s.status === "idle") {
        if (e.type !== "synced") {
            return [s, []];
        }
        return schedule(s, s.issued, s.completed ?? null, s.failed, e);
    }
    if (e.type === "synced") {
        if (e.available) {
            return [s, []];
        }
        return [{ status: "idle", issued: s.issued, completed: null, failed: {} }, [{ type: "probe.abort", attempt: s.attempt }]];
    }
    if (e.attempt !== s.attempt) {
        return [s, []];
    }
    const abort: Effect = { type: "probe.abort", attempt: e.attempt };
    if (e.type === "probe.succeeded") {
        const [nextState, effects] = schedule(null, s.issued, s.command.key, s.failed, e);
        effects.unshift(abort);
        return [nextState, effects];
    }
    const failed = { ...s.failed, [s.command.key]: true };
    const [nextState, effects] = schedule(null, s.issued, null, failed, e);
    effects.unshift(abort, { type: "probe.error", cause: e.cause });
    return [nextState, effects];
};

// The controller for one window's dialog. `env` has `api` (the `wsl` contract's value or
// null), the services it uses, the catalog's search editor and `changed`, fired whenever what
// the dialog shows moves.
function controller(env) {
    // Disposed until the dialog opens, as Desktop's dialog component mounts with it.
    const self: { state: State; probes: ProbeState; model: typeof modelView; dispatch: typeof dispatch; refresh: typeof refresh; availability: typeof availability; open: typeof open; dispose: typeof dispose } = {
        state: { status: "disposed", issued: 0 },
        probes: { status: "disposed", issued: 0, completed: null, failed: {} },
        model: modelView, dispatch, refresh, availability, open, dispose,
    };
    const runs: Record<number, { call: number; attempt: number; timer: ReturnType<typeof task.delay> }> = {};
    const probeRuns: typeof runs = {};
    let synced = null;

    function contract() {
        return env.api();
    }

    function current() {
        const c = contract();
        if (c) {
            return c.state;
        }
        return {
            runtime: { available: false, error: env.I18n.T("error.unavailable") },
            installed: [],
            online: [],
            distroProbes: {},
            opencodeChecks: {},
            pendingRestart: false,
            servers: [],
            hostJob: "idle",
            distroJobs: {},
        };
    }

    function modelView(probingAddable?: boolean) {
        const probing =
            probingAddable === undefined || probingAddable === null
                ? self.probes.status === "running" && self.probes.command.kind === "addable"
                : probingAddable;
        return model.build(current(), self.state, env.search.Text(), probing);
    };

    function input() {
        const base = self.model(false);
        const c = contract();
        return {
            plan: model.plan(current(), base.view, base.busy, base.selected, base.addable),
            busy: base.busy,
            available: c !== null,
        };
    }

    function toastError(cause) {
        env.Toast.Error(env.I18n.T("common.requestFailed"), cause);
    }

    function request(kind, arg) {
        const c = contract();
        if (!c) {
            return null;
        }
        return c.request(kind, arg);
    }

    // Calls that settled since they were made: their outcomes from the contract's `results`.
    function collect() {
        const c = contract();
        if (!c) {
            return;
        }
        for (const r of Object.values(runs)) {
            const result = c.results[String(r.call)];
            if (result) {
                if (result.error) {
                    dispatch({ type: "action.failed", attempt: r.attempt, cause: result.error });
                } else {
                    dispatch({ type: "action.succeeded", attempt: r.attempt });
                }
            }
        }
        for (const r of Object.values(probeRuns)) {
            const result = c.results[String(r.call)];
            if (result) {
                const i = input();
                if (result.error) {
                    probeDispatch({
                        type: "probe.failed",
                        attempt: r.attempt,
                        cause: result.error,
                        plan: i.plan,
                        busy: i.busy,
                        available: i.available,
                    });
                } else {
                    probeDispatch({
                        type: "probe.succeeded",
                        attempt: r.attempt,
                        plan: i.plan,
                        busy: i.busy,
                        available: i.available,
                    });
                }
            }
        }
    }

    function runEffect(effect: Effect) {
        const t = effect.type;
        if (t === "probes.reset") {
            probeDispatch({ type: "reset" });
        } else if (t === "dialog.close") {
            env.Dialog.Close();
        } else if (t === "toast.error") {
            toastError(effect.cause);
        } else if (t === "action.abort") {
            const r = runs[effect.attempt];
            delete runs[effect.attempt];
            if (r) {
                task.cancel(r.timer);
            }
        } else if (t === "action.run") {
            const attempt = effect.attempt;
            const a = effect.action;
            const kind =
                a.kind === "install-wsl"
                    ? "installWsl"
                    : a.kind === "refresh-distros"
                      ? "refreshDistros"
                      : a.kind === "install-opencode"
                        ? "installOpencode"
                        : a.kind === "add-server"
                          ? "addServer"
                          : "installDistro";
            const call = request(kind, a.distro);
            if (call == null) {
                dispatch({ type: "action.failed", attempt, cause: env.I18n.T("error.unavailable") });
                return;
            }
            // A call that timed out has no cause; its toast says only that the request failed.
            runs[attempt] = {
                attempt,
                call,
                timer: task.delay(effect.timeout, () => {
                    delete runs[attempt];
                    dispatch({ type: "action.failed", attempt });
                }),
            };
            collect();
        } else if (t === "probe.error") {
            toastError(effect.cause);
        } else if (t === "probe.abort") {
            const r = probeRuns[effect.attempt];
            delete probeRuns[effect.attempt];
            if (r) {
                task.cancel(r.timer);
            }
        } else if (t === "probe.run") {
            const attempt = effect.attempt;
            const command = effect.command;
            const call =
                command.kind === "addable" ? request("probeAddable", command.distros) : request(command.action, null);
            if (call == null) {
                return;
            }
            probeRuns[attempt] = {
                attempt,
                call,
                timer: task.delay(effect.timeout, () => {
                    delete probeRuns[attempt];
                    const i = input();
                    probeDispatch({
                        type: "probe.failed",
                        attempt,
                        cause: "WSL probe timed out",
                        plan: i.plan,
                        busy: i.busy,
                        available: i.available,
                    });
                }),
            };
            collect();
        }
    }

    // Offers the probe machine what the dialog shows now, when its plan, busy or availability moved.
    function sync() {
        const i = input();
        const key = `${i.plan ? i.plan.key : ""}|${i.busy}|${i.available}`;
        if (key === synced) {
            return;
        }
        synced = key;
        probeDispatch({ type: "synced", plan: i.plan, busy: i.busy, available: i.available });
    }

    const queue: ({ machine: "dialog"; event: Event } | { machine: "probes"; event: ProbeEvent })[] = [];
    let draining = false;
    function drain() {
        if (draining) {
            return;
        }
        draining = true;
        try {
            while (queue.length > 0) {
                const item = queue.shift();
                let effects;
                if (item.machine === "dialog") {
                    [self.state, effects] = dialog.transition(self.state, item.event);
                } else {
                    [self.probes, effects] = dialog.probeTransition(self.probes, item.event);
                }
                for (const effect of effects) {
                    runEffect(effect);
                }
            }
        } finally {
            draining = false;
        }
        sync();
        env.changed();
    }

    function dispatch(e: Event) {
        queue.push({ machine: "dialog", event: e });
        drain();
    }
    function probeDispatch(e: ProbeEvent) {
        queue.push({ machine: "probes", event: e });
        drain();
    }


    // The app half's state or results moved.
    function refresh() {
        collect();
        sync();
        env.changed();
    };

    function availability(available: boolean) {
        dispatch({ type: "availability.changed", available });
    };

    // The dialog opens afresh.
    function open() {
        for (const r of Object.values(runs)) {
            runEffect({ type: "action.abort", attempt: r.attempt });
        }
        for (const r of Object.values(probeRuns)) {
            runEffect({ type: "probe.abort", attempt: r.attempt });
        }
        self.state = dialog.initial();
        self.probes = dialog.probesInitial();
        synced = null;
        sync();
    };

    // The dialog went away: its call and probe end with it.
    function dispose() {
        dispatch({ type: "disposed" });
        probeDispatch({ type: "disposed" });
    };

    return self;
};

module.exports = dialog;
