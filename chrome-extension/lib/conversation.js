// Only the final transcript can be sent. EagerEndOfTurn may be followed by
// TurnResumed. Even a final turn must not silently answer an agent's question.
export function turns(onDraft, onFinal) {
  let last = -1
  return ({ event, transcript, turn_index: index }) => {
    if (!Number.isSafeInteger(index) || index <= last || typeof transcript !== "string") return
    if (event === "EndOfTurn") {
      last = index
      onDraft("")
      if (transcript.trim()) onFinal(transcript.trim())
    } else if (["StartOfTurn", "Update", "TurnResumed", "EagerEndOfTurn"].includes(event)) {
      onDraft(transcript)
    }
  }
}

export function maySend({ auto, draft, asking, sending, text }) {
  return auto && !draft && !asking && !sending && text.length <= 2000
}

// One resource owner per call, including requests still waiting for permission.
export function conversation(worker, { status, interim, final, ended }) {
  const ctx = new AudioContext({ sampleRate: 16000 })
  const socket = new WebSocket(worker.origin.replace(/^http/, "ws") + "/live")
  const receive = turns(interim, final)
  let stream, mic, playback, closed = false, started = false
  const deadline = setTimeout(() => stop("Voice connection timed out."), 15000)

  function interrupt() {
    if (!playback) return
    playback.abort.abort()
    playback.source?.stop()
    playback = null
    if (!closed) status("Listening…")
  }
  function stop(reason = "Call ended.") {
    if (closed) return
    closed = true
    clearTimeout(deadline)
    interrupt()
    stream?.getTracks().forEach(t => t.stop())
    mic?.disconnect()
    socket.close()
    void ctx.close()
    interim("")
    ended(reason)
  }
  async function speak(text) {
    if (closed) return
    interrupt()
    const item = playback = { abort: new AbortController() }
    try {
      const response = await fetch(worker.origin + "/speak", {
        method: "POST", body: text, headers: { Authorization: "Bearer " + worker.token },
        credentials: "omit", redirect: "error", signal: AbortSignal.any([item.abort.signal, AbortSignal.timeout(15000)]),
      })
      if (!response.ok) throw new Error()
      const buffer = await ctx.decodeAudioData(await response.arrayBuffer())
      if (item !== playback) return
      const source = item.source = ctx.createBufferSource()
      source.buffer = buffer
      source.connect(ctx.destination)
      source.onended = () => {
        if (item === playback) {
          playback = null
          status("Listening…")
        }
      }
      status("Agent speaking. Interrupt to take the microphone.")
      source.start()
    } catch {
      if (item === playback) {
        playback = null
        status("Could not play the reply. Listening…")
      }
    }
  }
  async function start() {
    clearTimeout(deadline)
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL("lib/microphone.js"))
      if (closed) return
      const audio = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      if (closed) return audio.getTracks().forEach(t => t.stop())
      stream = audio
      stream.getAudioTracks()[0].onended = () => stop("Microphone disconnected.")
      mic = new AudioWorkletNode(ctx, "microphone", { numberOfOutputs: 0 })
      ctx.createMediaStreamSource(stream).connect(mic)
      mic.port.onmessage = ({ data }) => {
        if (closed || socket.readyState !== WebSocket.OPEN) return
        if (socket.bufferedAmount > 64000) return stop("Audio connection too slow.")
        // Keep the stream ticking with silence while reading a reply aloud.
        socket.send(playback?.source ? new ArrayBuffer(data.byteLength) : data)
      }
      status("Listening…")
    } catch { stop("Check microphone permission and try again.") }
  }
  socket.onopen = () => socket.send(worker.token)
  socket.onmessage = ({ data }) => {
    if (closed) return
    try {
      const event = JSON.parse(data)
      if (event.event === "Ready") {
        if (!started) { started = true; void start() }
      } else if (event.type === "Error") stop("Transcription failed.")
      else receive(event)
    } catch { stop("Unexpected response from voice Worker.") }
  }
  socket.onclose = e => stop(e.code === 1008 ? "Check the voice token." : "Voice disconnected.")
  socket.onerror = () => stop("Could not connect to the voice Worker.")
  void ctx.resume().catch(() => stop("Audio playback unavailable."))
  return { stop, interrupt, speak }
}
