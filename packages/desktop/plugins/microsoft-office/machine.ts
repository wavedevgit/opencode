// Each Office file the viewers show, as Desktop's file view and its worker machine take one
// (`artifact-view.tsx` `ArtifactViewer`, `worker-machine.ts`): its bytes are read, bytes no
// engine can open show the binary placeholder with why (`problem`), the rest open on a thread of
// their own, and an engine that fails shows the placeholder too. Only the files shown last stay
// open, so their threads give their memory back.

export type File = { kind: OfficeDocument["kind"]; directory: string; status: { kind: "reading"; attempt: number } | { kind: "open"; document: OfficeDocument; size: number } | { kind: "binary"; size: number; reason: string } };
export type State = { issued: number; files: Record<string, File>; order: string[] };
export type Event = { type: "shown"; path: string; kind: File["kind"]; directory: string } | { type: "read"; path: string; attempt: number; file: OfficeFile } | { type: "disposed" };
export type Effect = { type: "close"; document: OfficeDocument } | { type: "open"; path: string; directory: string; kind: File["kind"]; attempt: number };

// Files kept open: the one showing and the one before it, so switching back is instant.
const KEPT = 2;

function create(): State {
    return { issued: 0, files: {}, order: [] };
};

function forget(state: State, path: string, effects: Effect[]) {
    const file = state.files[path];
    if (file && file.status.kind === "open") {
        effects.push({ type: "close", document: file.status.document });
    }
    delete state.files[path];
    const at = state.order.indexOf(path);
    if (at !== -1) {
        state.order.splice(at, 1);
    }
}

// File path is shown again: it becomes the most recent, which stays open longest.
function touch(state: State, path: string) {
    const at = state.order.indexOf(path);
    if (at !== -1 && at !== state.order.length - 1) {
        state.order.splice(at, 1);
        state.order.push(path);
    }
};

function step(state: State, event: Event): Effect[] {
    const effects: Effect[] = [];
    if (event.type === "shown") {
        const file = state.files[event.path];
        const at = state.order.indexOf(event.path);
        if (file && file.kind === event.kind && file.directory === event.directory) {
            if (at !== -1 && at !== state.order.length - 1) {
                state.order.splice(at, 1);
                state.order.push(event.path);
            }
            return effects;
        }
        if (file) {
            forget(state, event.path, effects);
        }
        state.issued += 1;
        state.files[event.path] = {
            kind: event.kind,
            directory: event.directory,
            status: { kind: "reading", attempt: state.issued },
        };
        state.order.push(event.path);
        effects.push({
            type: "open",
            path: event.path,
            directory: event.directory,
            kind: event.kind,
            attempt: state.issued,
        });
        while (state.order.length > KEPT) {
            forget(state, state.order[0], effects);
        }
    } else if (event.type === "read") {
        const file = state.files[event.path];
        const found = event.file;
        // A file shown again or let go since: its answer settles nothing, and its document goes.
        if (!file || file.status.kind !== "reading" || file.status.attempt !== event.attempt) {
            if (found.document) {
                effects.push({ type: "close", document: found.document });
            }
            return effects;
        }
        if (found.document) {
            file.status = { kind: "open", document: found.document, size: found.size };
        } else if (found.signature === "compound") {
            file.status = { kind: "binary", size: found.size, reason: "problem.compound" };
        } else if (found.signature === "other") {
            file.status = { kind: "binary", size: found.size, reason: "problem.format" };
        } else if (
            found.error &&
            (found.error.includes("Depth") ||
                found.error.includes("nesting") ||
                found.error.includes("recursion limit") ||
                found.error.includes("levels deep"))
        ) {
            file.status = { kind: "binary", size: found.size, reason: "problem.depth" };
        } else {
            file.status = { kind: "binary", size: found.size, reason: "problem.openFailed" };
        }
    } else if (event.type === "disposed") {
        for (const path of Object.keys(state.files)) {
            forget(state, path, effects);
        }
    }
    return effects;
};

const machine = { KEPT, new: create, touch, step };
export type OfficeMachine = typeof machine;
module.exports = machine;
