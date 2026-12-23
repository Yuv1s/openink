/** A fresh 128-bit signing session ID (D22). */
export const createSessionId = () => crypto.getRandomValues(new Uint8Array(16))
