// Native voice panel: one reactive orb, transient tool activity, and the voice-only transcript.
import type { VoiceMessage, VoicePanel, VoicePanelEnv, VoicePhase } from "./types";

const ui = require("@opencode/ui");

const BODY: UiTextProps = { size: 14, lineHeight: 21, color: "text-base", wrap: true, selectable: true, dir: "auto" };
const SECONDARY: UiTextProps = { size: 12, lineHeight: 18, color: "text-weak", wrap: true };

function message(m: VoiceMessage) {
    if (m.role === "assistant") {
        return ui.col({ key: m.id, w: "full" }, [
            ui.markdown({ source: m.text, size: 14, lineHeight: 22, w: "full", selectable: true }),
        ]);
    }
    return ui.col({ key: m.id, w: "full", align: "end" }, [
        ui.row({ w: "82%", justify: "end" }, [
            ui.col({ shrink: true, px: 12, py: 8, radius: 8, fill: "surface-2" }, [ui.text(m.text, BODY)]),
        ]),
    ]);
}

function stage(env: VoicePanelEnv, view: View, session: string, phase: VoicePhase) {
    const label = env.I18n.T(phase === "idle" ? "orb.start" : phase === "listening" ? "orb.send" : "orb.cancel");
    const energy = view.reducedMotion || phase === "idle" ? 0 : Math.max(0, Math.min(1, env.energy()));
    const t = env.pulseVersion() * 0.22;
    return ui.col({ w: "full", align: "center", px: 20, pt: 28, pb: 20, gap: 18 }, [
        ui.box({ w: 164, h: 164, center: true }, [
            ui.box({
                key: "voice-orb",
                w: 140,
                h: 140,
                radius: 70,
                fill: "accent",
                gradient: ["accent-hover", "accent"],
                radial: 100,
                cx: 0.28,
                cy: 0.2,
                center: true,
                focusable: true,
                role: "button",
                label,
                help: label,
                pressScale: view.reducedMotion ? 1 : 0.97,
                scale: 1 + energy * (0.045 + 0.018 * Math.sin(t)),
                offset: { x: Math.sin(t * 2.7) * energy * 1.5, y: Math.cos(t * 2.1) * energy },
                onPress: view.Handler(() => env.toggle(session)),
            }, [ui.icon("voice", { size: 32, color: "icon-on-accent" })]),
        ]),
        ui.text(env.I18n.T(`status.${phase}`), {
            role: "status", size: 13, weight: "medium", lineHeight: 20, color: "text-base", textAlign: "center",
        }),
    ]);
}

function tools(env: VoicePanelEnv, session: string) {
    const entries = env.tools(session);
    if (entries.length === 0) return null;
    return ui.col({ key: "voice-tools", w: "full", px: 20, pb: 16, gap: 6, role: "status" }, entries.map((tool) =>
        ui.row({ key: tool.id, w: "full", gap: 8, align: "center" }, [
            tool.phase === "running" || tool.phase === "preparing"
                ? ui.loader({ size: 12 })
                : ui.icon(tool.phase === "failed" ? "close" : "check", { size: 12, color: "icon-weak" }),
            ui.text(tool.name, { ...SECONDARY, grow: 1, minW: 0, wrap: false }),
            ui.text(env.I18n.T(`tools.${tool.phase}`), SECONDARY),
        ])
    ));
}

function dock(env: VoicePanelEnv, view: View, session: string, phase: VoicePhase) {
    const idle = phase === "idle";
    const soundLabel = env.I18n.T(env.muted() ? "sounds.unmute" : "sounds.mute");
    return ui.col({ key: "voice-dock", w: "full", align: "center", px: 16, py: 14, gap: 8 }, [
        ui.row({ gap: 8, align: "center" }, [
            ui.button({
                key: "voice-stop", text: env.I18n.T("stop"), icon: "stop", variant: "neutral", size: "small",
                disabled: idle, help: env.I18n.T(idle ? "stop.idle" : "stop.help"),
                onPress: view.Handler(() => env.stop(session)),
            }),
            ui.button({
                key: "voice-clear", text: env.I18n.T("clear"), variant: "neutral", size: "small",
                disabled: idle && env.saved(session).length === 0, help: env.I18n.T("clear.help"),
                onPress: view.Handler(() => env.clear(session)),
            }),
            ui.iconButton({
                key: "voice-sounds", icon: env.muted() ? "sound-off" : "volume", size: "small", variant: "ghost-muted",
                label: soundLabel, help: soundLabel, pressed: !env.muted(),
                onPress: view.Handler(() => env.toggleMuted()),
            }),
        ]),
        ui.text(env.I18n.T(idle ? "hint.idle" : phase === "listening" ? "hint.listening" : "hint.cancel"), {
            ...SECONDARY, textAlign: "center",
        }),
    ]);
}

function render(env: VoicePanelEnv, view: View, props: PanelProps) {
    const session = props.sessionId;
    env.rendered(session);
    const messages = env.saved(session);
    const theme = `${env.Theme.Current().id}:${env.Theme.IsDark()}:${env.I18n.Locale().id}`;
    const phase = env.phase(session);
    const transcript = view.Memo(`voice-transcript-${session}`, `${env.chats.Version()}:${theme}`, () =>
        ui.col({ key: "voice-scroll", w: "full", grow: 1, minH: 0, scrollY: true, stickBottom: true, align: "center" }, [
            ui.col({ w: "full", maxW: 600, px: 20, pt: 6, pb: 16, gap: 14 },
                messages.length > 0 ? ui.each(messages, "id", (m) => `${m.role}:${m.text.length}`, message) : [
                    ui.text(env.I18n.T("empty.title"), { size: 14, weight: "semibold", lineHeight: 20, color: "text-strong", textAlign: "center" }),
                    ui.text(env.I18n.T("empty.body"), { ...SECONDARY, textAlign: "center" }),
                ]),
        ])
    );
    return ui.col({ key: "voice-panel", w: "full", h: "full", fill: "bg-base" }, [
        view.Memo(`voice-stage-${session}`, `${phase}:${theme}:${view.reducedMotion}:${env.pulseVersion()}`, () => stage(env, view, session, phase)),
        view.Memo(`voice-tools-${session}`, `${env.changed.Version()}:${theme}`, () => tools(env, session)),
        transcript,
        ui.divider({ color: "border-base" }),
        view.Memo(`voice-dock-${session}`, `${env.changed.Version()}:${theme}`, () => dock(env, view, session, phase)),
    ]);
}

const panel: VoicePanel = { render };
module.exports = panel;
