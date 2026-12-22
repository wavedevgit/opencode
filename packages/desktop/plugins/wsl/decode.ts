// A small JSON decoder, for settings earlier versions saved as JSON text. Null for text that
// isn't JSON.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Decode = typeof decode;
function decode(text: unknown): Json {
    if (typeof text !== "string") {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

module.exports = decode;
