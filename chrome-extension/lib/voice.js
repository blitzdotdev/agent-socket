// Voice is pinned to one tab and one incarnation of its relay session.
export function voiceTarget(state, target) {
  if (!state?.connected || !target.sessionId || state.sessionId !== target.sessionId ||
      state.tabId !== target.tabId || state.paused || state.linkChanged || state.navAsk) {
    throw new Error("Voice stopped. Check the connection and site permissions in the popup.")
  }
}

export function voiceOrigin(input) {
  const url = new URL(input)
  if (!(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) ||
      url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("Enter the HTTPS origin of your voice Worker, without a path.")
  }
  return url.origin
}

export async function transcribe({ origin, token }, blob, signal) {
  const res = await fetch(origin + "/dictate", {
    method: "POST", body: blob, headers: { Authorization: "Bearer " + token },
    signal, redirect: "error", credentials: "omit", cache: "no-store",
  })
  if (!res.ok) throw new Error(res.status === 401 ? "Check the voice token." : "Transcription failed (" + res.status + ").")
  const { text } = await res.json()
  if (typeof text !== "string" || !text.trim()) throw new Error("No speech detected. Try again.")
  return text.trim()
}
