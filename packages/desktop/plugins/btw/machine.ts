// The side questions of every session (`machine.ts`): one chat per tab, each asked once and
// retried on demand. `step` takes an event and returns the effects to run against the server and
// the session store; chats this window never touched are read from the store.

export type Info = { question: string; created: number; agent: string; model?: { providerID: string; id: string; variant?: string } };
export type Saved = Info & { id: string; answer?: string; duration?: number };
export type Failure = { reason: string; message?: string };
export type Status = { kind: "running"; attempt: number; started: number } | { kind: "failed"; failure: Failure } | { kind: "answered"; answer: string; duration?: number };
export type State = { issued: number; sessions: Record<string, Record<string, { info: Info; status: Status }>> };
export type Event = { session: string; id: string } & (
    { type: "asked"; info: Info } | { type: "retried"; saved?: Saved; agent?: string; model?: Info["model"]; now: number } |
    { type: "succeeded"; attempt: number; text: string; now: number } | { type: "failed"; attempt: number; failure: Failure } | { type: "removed" }
);
type Effect = { type: "persist-question"; id: string; info: Info } | { type: "open-tab" | "delete-chat"; id: string } | { type: "generate"; id: string; attempt: number; question: string } | { type: "persist-answer"; id: string; answer: string; duration: number; agent: string; model?: Info["model"] };

function create(): State {
    return { issued: 0, sessions: {} };
};

function live(state: State, session: string, id: string) {
    const chats = state.sessions[session];
    return chats ? (chats[id] ?? null) : null;
}

function put(state: State, session: string, id: string, chat: { info: Info; status: Status }) {
    const chats = state.sessions[session] || {};
    chats[id] = chat;
    state.sessions[session] = chats;
}

function trim(s: string) {
    return (s || "").trim();
}

// The running chat of `attempt`, if it still is.
function running(state: State, session: string, id: string, attempt: number): [Info | null, number] {
    const c = live(state, session, id);
    if (c && c.status.kind === "running" && c.status.attempt === attempt) {
        return [c.info, c.status.started];
    }
    return [null, 0];
}

function step(state: State, event: Event): Effect[] {
    if (event.type === "asked") {
        const question = trim(event.info.question);
        if (question === "" || live(state, event.session, event.id)) {
            return [];
        }
        state.issued += 1;
        const attempt = state.issued;
        const info = { ...event.info, question };
        put(state, event.session, event.id, {
            info,
            status: { kind: "running", attempt, started: info.created ?? 0 },
        });
        return [
            { type: "persist-question", id: event.id, info },
            { type: "open-tab", id: event.id },
            { type: "generate", id: event.id, attempt, question },
        ];
    } else if (event.type === "retried") {
        // A stored chat this window never asked (one restored after a reload) is retryable too.
        const c = live(state, event.session, event.id);
        let info: Info;
        if (c) {
            if (c.status.kind !== "failed") {
                return [];
            }
            info = { ...c.info };
        } else if (event.saved && trim(event.saved.answer || "") === "") {
            const s = event.saved;
            info = { question: s.question, created: s.created, agent: s.agent, model: s.model };
        } else {
            return [];
        }
        state.issued += 1;
        const attempt = state.issued;
        if (event.agent && event.agent !== "") {
            info.agent = event.agent;
        }
        info.model = event.model ?? info.model;
        put(state, event.session, event.id, {
            info,
            status: { kind: "running", attempt, started: event.now },
        });
        return [{ type: "generate", id: event.id, attempt, question: info.question }];
    } else if (event.type === "succeeded") {
        const [info, started] = running(state, event.session, event.id, event.attempt);
        if (info == null) {
            return [];
        }
        const answer = trim(event.text);
        // A reply without visible text is a failure the user can retry, not an empty answer.
        if (answer === "") {
            put(state, event.session, event.id, {
                info,
                status: { kind: "failed", failure: { reason: "empty" } },
            });
            return [];
        }
        const duration = Math.max(event.now - started, 0);
        put(state, event.session, event.id, {
            info,
            status: { kind: "answered", answer, duration },
        });
        return [
            {
                type: "persist-answer",
                id: event.id,
                answer,
                duration,
                agent: info.agent,
                model: info.model,
            },
        ];
    } else if (event.type === "failed") {
        const [info] = running(state, event.session, event.id, event.attempt);
        if (info) {
            put(state, event.session, event.id, {
                info,
                status: { kind: "failed", failure: event.failure },
            });
        }
        return [];
    }
    // A request still running answers into no chat (its attempt is gone), so it needs no abort.
    const chats = state.sessions[event.session];
    if (chats) {
        delete chats[event.id];
        if (Object.keys(chats).length === 0) {
            delete state.sessions[event.session];
        }
    }
    return [{ type: "delete-chat", id: event.id }];
};

function find(saved: Saved[], id: string) {
    for (const s of saved) {
        if (s.id === id) {
            return s;
        }
    }
    return null;
}


// The question `id`'s tab shows: the live chat's, else the stored one's; null when it has none.
function tab(state: State, saved: Saved[], session: string, id: string) {
    const c = live(state, session, id);
    if (c) {
        return c.info.question;
    }
    const s = find(saved, id);
    return s ? s.question : null;
};

// What `id`'s panel shows, with what the chat was asked with.
function view(state: State, saved: Saved[], session: string, id: string): [Status | { kind: "missing" } | { kind: "running" }, Info | null] {
    const c = live(state, session, id);
    if (c) {
        const st = c.status;
        if (st.kind === "running") {
            return [{ kind: "running" }, c.info];
        } else if (st.kind === "failed") {
            return [{ kind: "failed", failure: st.failure }, c.info];
        }
        return [{ kind: "answered", answer: st.answer, duration: st.duration }, c.info];
    }
    const s = find(saved, id);
    if (s == null) {
        return [{ kind: "missing" }, null];
    }
    const info = { question: s.question, created: s.created, agent: s.agent, model: s.model };
    if (s.answer == null) {
        return [{ kind: "failed", failure: { reason: "interrupted" } }, info];
    }
    const answer = trim(s.answer);
    // Builds before this machine stored a blank reply as the answer.
    if (answer === "") {
        return [{ kind: "failed", failure: { reason: "empty" } }, info];
    }
    return [{ kind: "answered", answer, duration: s.duration }, info];
};

const machine = { new: create, step, find, tab, view };
export type BtwMachine = typeof machine;
module.exports = machine;
