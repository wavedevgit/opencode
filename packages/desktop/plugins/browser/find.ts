// Find in page state machine and bar UI matching upstream
// `packages/gui-plugins/src/browser/find-machine.ts` and `find-bar.tsx`.
// Per-tab query and match state; ready to connect to WS-1's `FindHandler` capability as soon as
// the engine advertises `find: true`.

const ui = require("@opencode/ui");
import type { FindState, FindEvent } from "./types";


const initial = function (): FindState {
    return { status: "closed", query: "" };
};

// Changing or closing the query invalidates any in-flight match result (`find-machine.ts`).
const step = function (state: FindState, event: FindEvent): FindState {
    if (event.type === "open") {
        if (state.status === "closed") {
            return { status: "editing", query: state.query };
        }
        return state;
    }
    if (state.status === "closed") {
        return state;
    }
    if (event.type === "close") {
        return { status: "closed", query: state.query };
    } else if (event.type === "query") {
        return { status: "editing", query: event.query };
    } else if (event.type === "issued") {
        return { status: "searching", query: state.query, id: event.id };
    } else {
        if (state.status !== "searching" || event.type !== "result" || event.id !== state.id || !event.finalUpdate) {
            return state;
        }
        return { status: "found", query: state.query, active: event.active, total: event.total };
    }
};

const view = function (state: FindState) {
    if (state.status === "closed") {
        return null;
    }
    return {
        query: state.query,
        result: state.status === "found" ? { active: state.active, total: state.total } : null,
    };
};

// Renders the 36 pt Find in page bar (`find-bar.tsx::FindBar`, `live-browser-find-dark.png`).
const render = function (view: View, i18n: I18nService, editor: Editor, current: NonNullable<ReturnType<typeof find.view>>, onPrev: () => void, onNext: () => void, onClose: () => void) {
    const hasQuery = current.query !== "";
    const items = [
        ui.icon("magnifying-glass", { size: 14, color: "icon-weak" }),
        ui.field({
            key: "browser-find-input",
            editor,
            variant: "bare",
            dir: "auto",
            placeholder: i18n.T("find.open"),
            label: i18n.T("find.open"),
            keys: ["Escape", "Shift+Enter"],
            grow: 1,
            ml: 4,
        }),
    ];
    if (current.result != null) {
        const countKey = current.result.total === 1 ? "find.matches.one" : "find.matches.other";
        const countText = i18n.T(countKey, { active: current.result.active, count: current.result.total });
        items.push(ui.text(countText, {
            key: "browser-find-count",
            role: "status",
            px: 4,
            size: 12,
            weight: "regular",
            lineHeight: 16,
            tabular: true,
            noWrap: true,
            color: "text-muted",
        }));
    }
    items.push(ui.iconButton({
        key: "browser-find-prev",
        icon: "chevron-up",
        variant: "ghost-muted",
        size: "small",
        label: i18n.T("find.previous"),
        help: i18n.T("find.previous"),
        disabled: !hasQuery,
        onPress: hasQuery ? () => {
            onPrev();
        } : undefined,
    }));
    items.push(ui.iconButton({
        key: "browser-find-next",
        icon: "chevron-down",
        variant: "ghost-muted",
        size: "small",
        label: i18n.T("find.next"),
        help: i18n.T("find.next"),
        disabled: !hasQuery,
        onPress: hasQuery ? () => {
            onNext();
        } : undefined,
    }));
    items.push(ui.iconButton({
        key: "browser-find-close",
        icon: "close",
        variant: "ghost-muted",
        size: "small",
        label: i18n.T("find.close"),
        help: i18n.T("find.close"),
        onPress: () => {
            onClose();
        },
    }));
    return ui.col({ key: "browser-find-bar", role: "region", label: i18n.T("find.open"), w: "full" }, [
        ui.row({ w: "full", h: 35, px: 12, gap: 4, align: "center", fill: "surface-1" }, items),
        ui.col({ w: "full", h: 1, fill: "border-weak" }),
    ]);
};

const find = { initial, step, view, render };
export type FindModule = typeof find;
module.exports = find;
