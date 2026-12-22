import type { VoiceInputModule } from "./types";

// Capture is host-produced mono PCM16 WAV. Reject clicks and rumble before sending audio to Hex.
// shortcut: energy and zero-crossing gating cannot distinguish background voices; use trained VAD for that.
function prepare(wav: Uint8Array, noiseFloor: number) {
    if (wav.length < 44) return null;
    const header = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    if (header.getUint16(22, true) !== 1 || header.getUint16(34, true) !== 16 || header.getUint32(24, true) !== 16000) return null;
    const output = wav.slice();
    const samples = new DataView(output.buffer, output.byteOffset, output.byteLength);
    const highPass = Math.exp(-2 * Math.PI * 90 / 16000);
    const lowPass = 1 - Math.exp(-2 * Math.PI * 3800 / 16000);
    const threshold = Math.max(0.005, noiseFloor * 1.6);
    let previous = 0;
    let high = 0;
    let filtered = 0;
    let energy = 0;
    let crossings = 0;
    let frames = 0;
    let speechFrames = 0;
    for (let offset = 44; offset + 1 < wav.length; offset += 2) {
        const value = header.getInt16(offset, true) / 32768;
        high = highPass * (high + value - previous);
        previous = value;
        const next = filtered + lowPass * (high - filtered);
        if ((next >= 0) !== (filtered >= 0)) crossings += 1;
        filtered = next;
        energy += next * next;
        samples.setInt16(offset, Math.round(Math.max(-1, Math.min(1, next)) * 32767), true);
        frames += 1;
        if (frames < 320) continue;
        // Hiss has many more zero crossings than voiced speech; isolated transients are too short.
        if (Math.sqrt(energy / frames) >= threshold && crossings / frames < 0.32) speechFrames += 1;
        frames = 0;
        energy = 0;
        crossings = 0;
    }
    return speechFrames >= 8 ? output : null;
}

const input: VoiceInputModule = { prepare };
module.exports = input;
