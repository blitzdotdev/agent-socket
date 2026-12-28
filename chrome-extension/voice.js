import { transcribe, voiceOrigin, voiceTarget } from "./lib/voice.js"

const $ = (selector) => document.querySelector(selector)
const params = new URLSearchParams(location.hash.slice(1))
const target = { tabId: Number(params.get("tab")), sessionId: params.get("session") }
const message = (type, data) => chrome.runtime.sendMessage({ ...target, type, ...data })
const record = $("#record"), draft = $("#draft"), send = $("#send")
const status = (text) => { $("#status").textContent = text }
let connected = false, busy = false, ask = null, recorder = null, timer
const lifetime = new AbortController()

function controls() {
  record.disabled = !connected || (busy && !recorder)
  record.textContent = recorder ? "Finish dictation" : "Dictate"
  record.setAttribute("aria-pressed", String(!!recorder))
  send.disabled = !connected || busy || !draft.value.trim() || draft.value.length > draft.maxLength
  send.textContent = ask ? "Answer question" : "Send message"
  for (const field of document.querySelectorAll("input, textarea, #forget")) field.disabled = busy || lifetime.signal.aborted
}
draft.oninput = controls

function stop(reason) {
  lifetime.abort()
  connected = false
  clearTimeout(timer)
  if (recorder?.state === "recording") recorder.stop()
  controls()
  status(reason)
}
window.addEventListener("pagehide", () => stop("Voice closed."))

async function refresh() {
  try {
    const snap = await message("snapshot")
    if (lifetime.signal.aborted) return
    voiceTarget(snap, target)
    $("#site").textContent = new URL(snap.boundTab.url).host
    if (!connected) status("Dictate, then review and send.")
    connected = true
    ask = snap.talk.ask
    $("#question").hidden = !ask
    $("#question").textContent = ask ? [ask.text, ...ask.options].join("\n") : ""
    controls()
    timer = setTimeout(refresh, 750)
  } catch (e) { stop(e.message) }
}

const settings = (await chrome.storage.session.get("voiceWorker")).voiceWorker
if (settings) {
  $("#origin").value = settings.origin
  $("#token").value = settings.token
  $("details").open = false
}
$("#origin").oninput = () => { $("#token").value = "" }
$("#forget").onclick = async () => {
  $("#origin").value = $("#token").value = ""
  await chrome.storage.session.remove("voiceWorker")
}
function config() {
  const origin = voiceOrigin($("#origin").value)
  const token = $("#token").value.trim()
  if (!/^[\x21-\x7e]{32,}$/.test(token)) throw new Error("Check the voice token in Worker settings.")
  return { origin, token }
}

function capture(stream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 48000 })
    const current = recorder
    const limit = setTimeout(() => { if (current.state === "recording") current.stop() }, 60000)
    recorder.ondataavailable = e => chunks.push(e.data)
    recorder.onerror = () => {
      clearTimeout(limit)
      reject(new Error("Recording failed."))
    }
    recorder.onstop = () => {
      clearTimeout(limit)
      resolve(new Blob(chunks, { type: "audio/webm" }))
    }
    recorder.start()
    status("Listening for up to one minute…")
    controls()
  })
}

record.onclick = async () => {
  if (recorder) return recorder.stop()
  busy = true
  controls()
  try {
    const worker = config()
    await chrome.storage.session.set({ voiceWorker: worker })
    $("details").open = false
    status("Waiting for the microphone…")
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    let blob
    try {
      if (!connected) return
      blob = await capture(stream)
    } finally {
      stream.getTracks().forEach(t => t.stop())
      recorder = null
      controls()
    }
    if (!connected) return
    status("Transcribing…")
    const text = await transcribe(worker, blob, AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]))
    if (!connected) return
    draft.value = [draft.value.trim(), text].filter(Boolean).join(" ")
    status(draft.value.length > draft.maxLength ? "Shorten to 2,000 characters." : "Ready to review.")
    draft.disabled = false
    draft.focus()
  } catch (e) {
    if (connected) status(e.message)
  } finally { busy = false; controls() }
}

send.onclick = async () => {
  busy = true
  controls()
  try {
    const res = await message("voice_send", { text: draft.value.trim(), askId: ask?.id ?? null })
    if (!res.ok) throw new Error(res.error)
    draft.value = ""
    status(res.answered ? "Answered." : "Queued for the agent’s next action.")
  } catch (e) {
    if (connected) status(e.message)
  } finally { busy = false; controls() }
}

await refresh()
