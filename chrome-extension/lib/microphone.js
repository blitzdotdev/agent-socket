// AudioWorklet. Send 80 ms frames of 16 kHz linear PCM, little-endian.
class Microphone extends AudioWorkletProcessor {
  constructor() {
    super()
    this.samples = new DataView(new ArrayBuffer(2560))
    this.offset = 0
  }
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (channel) for (const sample of channel) {
      this.samples.setInt16(this.offset, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true)
      this.offset += 2
      if (this.offset === this.samples.byteLength) {
        this.port.postMessage(this.samples.buffer)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor("microphone", Microphone)
