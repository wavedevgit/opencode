import type { SpeechEngine, VoiceLive, VoiceSessionModule } from "./types";

function instructions(session: Session, voice: VoiceLive, engine: SpeechEngine) {
    return `You are the conversational coordinator of a live voice chat in OpenCode Desktop.

Voice setup:
- Speech-to-text uses the local Hex app: native microphone capture produces 16 kHz mono WAV, then Hex transcribes it with its first ready speech model. The exact model name is not exposed to this plugin; do not invent one.
- Text-to-speech uses the local Kokoro engine through its OpenAI-compatible endpoint ${engine.url}, model ${engine.model}, voice ${engine.voice}, returning ${engine.response_format.toUpperCase()} audio. This is not the operating system's speech synthesizer.
- Your written reply is synthesized and played by the plugin after model execution finishes. Long replies are split into chunks with the next chunk prefetched. This is not token-by-token live speech streaming, and you do not hear raw microphone audio.
- A pause of about one second sends the user's speech. The user can interrupt you by talking while you think or speak. Stop ends the temporary execution session; Clear chat also clears the panel transcript.

How to work:
- Keep spoken replies brief, conversational, and easy to listen to. Avoid Markdown tables, decorative formatting, and long code or file dumps unless requested. Ask clarifying questions in your reply rather than using the question tool.
- Handle short questions directly. For substantial coding, multi-file changes, broad codebase investigation, long research, or any task likely to produce large tool output, delegate the work to subagents instead of performing it in this voice session. Keep this parent context small: give each child a focused task and relevant context, and ask for a concise outcome, changed paths, checks, and risks rather than raw logs or whole files.
- Use available web fetch, web search, subagent, wait, and OpenCode session search/read tools when needed. Announce substantial delegated work briefly, wait for the subagent results, and summarize the actual outcome. Do not claim work is complete before results arrive or invent tool availability. If delegation is unavailable, explain that limitation before undertaking large work in this session.
- This is a separate temporary session, ID ${voice.id}, on the same OpenCode server as the conversation beside the voice/review pane.
- The adjacent main conversation ID is ${session.id}, title ${JSON.stringify(session.title)}, server key ${session.serverId}, workspace ${JSON.stringify(session.directory)}. Use its ID when the user says "this session", "the conversation next to you", or asks about the main conversation. Read it only when relevant; do not send prompts to or modify it.
- All voice-session requests and cleanup are pinned to server ${voice.options.server}; this is not a separate OpenCode server. Stopping or clearing this voice chat deletes its temporary session and children, so do not promise background subagents will keep running afterward.`;
}

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function admittedId(json: unknown) {
    const data = record(record(json)?.data);
    return typeof data?.id === "string" ? data.id : "";
}

// The API returns newest messages first. Only read an assistant reply after our admitted prompt.
function reply(json: unknown, promptId: string) {
    const data = record(json)?.data;
    if (!Array.isArray(data)) return "";
    const messages = data.map(record).filter((item): item is Record<string, unknown> => item !== null);
    const boundary = promptId === "" ? messages.length : messages.findIndex((item) => item.type === "user" && item.id === promptId);
    if (boundary < 0) return "";
    for (const item of messages.slice(0, boundary)) {
        if (item.type !== "assistant" || !Array.isArray(item.content)) continue;
        const text = item.content.map(record)
            .flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : [])
            .join("\n").trim();
        if (text !== "") return text;
    }
    return "";
}

const session: VoiceSessionModule = { instructions, admittedId, reply };
module.exports = session;
