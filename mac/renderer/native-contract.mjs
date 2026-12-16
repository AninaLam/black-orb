/** Shared admission/response contract for Native's existing Face player. */
export const validFaceID = value => typeof value === "string" && /^[a-f0-9-]{36}$/i.test(value);
export const faceHealth = ready => ({
  ok: true, protocol: 2, exclusiveSession: 1,
  continuous: true, streaming: false, local: true, ready,
});
export const faceSession = (ready, owner) => ({
  state: ready ? "ready" : "warming", portrait: owner.portrait,
});
