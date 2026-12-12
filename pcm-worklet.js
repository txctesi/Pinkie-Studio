// Copies the program mix to the main thread as interleaved stereo blocks for the radio encoders.
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frames = 4800 // 100 ms at 48 kHz
    this.buffer = new Float32Array(this.frames * 2)
    this.offset = 0
    this.direct = null // MessagePort straight to the main process (bypasses the window's thread)
    this.port.onmessage = ({data}) => { if (data?.port) this.direct = data.port; if (data === 'legacy') this.direct = null }
  }
  process(inputs) {
    const input = inputs[0]
    const left = input[0], right = input[1] || input[0]
    if (!left) return true
    for (let i = 0; i < left.length; i++) {
      this.buffer[this.offset++] = left[i]
      this.buffer[this.offset++] = right[i]
      if (this.offset === this.buffer.length) {
        if (this.direct) {
          // 16-bit PCM for FFmpeg, sent from the audio thread.
          const pcm = new Int16Array(this.buffer.length)
          for (let j = 0; j < pcm.length; j++) { const v = Math.max(-1, Math.min(1, this.buffer[j])); pcm[j] = v < 0 ? v * 32768 : v * 32767 }
          // Copied, not transferred: Electron's main process cannot receive transferred buffers.
          try { this.direct.postMessage(pcm) } catch { this.direct = null }
          this.offset = 0
        } else {
          this.port.postMessage(this.buffer, [this.buffer.buffer])
          this.buffer = new Float32Array(this.frames * 2)
          this.offset = 0
        }
      }
    }
    return true
  }
}
registerProcessor('pcm-capture', PcmCapture)

// Plays PCM that arrives in irregular packets (YouTube, output captures) from a jitter buffer on
// the audio thread, so a busy or minimised window does not cause gaps. Input: interleaved stereo
// Float32 at the context rate. Keeps ~target seconds queued; on underrun it re-buffers silently.
class PcmPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const o = options.processorOptions || {}
    this.size = Math.round(sampleRate * 4) * 2          // 4 s ring, stereo
    this.ring = new Float32Array(this.size)
    this.read = 0; this.write = 0; this.fill = 0          // fill in samples (L+R)
    this.target = Math.round(sampleRate * (o.target || .3)) * 2
    this.max = Math.round(sampleRate * (o.max || 1.2)) * 2
    // Adaptive: each underrun raises the target by half (up to `ceiling`), so an irregular source
    // (YouTube's first seconds) settles after one or two gaps instead of stuttering repeatedly.
    this.ceiling = Math.round(sampleRate * (o.ceiling || 1)) * 2
    this.buffering = true
    this.played = false
    // Clock drift: the source (another window's audio clock, a capture) never runs at exactly this context's
    // rate, so the queue would slowly empty (a gap minutes into a song) or fill. Playback speed follows the
    // queue level by at most ±0.3% (~5 cents, inaudible), interpolating between samples.
    this.frac = 0; this.ratio = 1
    this.port.onmessage = ({data}) => {
      if (data === 'flush') { this.read = this.write = this.fill = 0; this.frac = 0; this.ratio = 1; this.buffering = true; this.played = false; return }
      // A direct MessagePort from the source process: audio arrives here without the window's thread.
      if (data?.port) { this.input?.close?.(); this.input = data.port; this.input.onmessage = event => this.push(event.data); return }
      this.push(data)
    }
  }
  push(samples) {
    if (!(samples instanceof Float32Array)) return
    {
      for (let i = 0; i < samples.length; i++) {
        this.ring[this.write] = samples[i]
        this.write = (this.write + 1) % this.size
      }
      this.fill = Math.min(this.size, this.fill + samples.length)
      // Too far behind (e.g. after a stall): drop the oldest audio to keep latency bounded.
      const max = Math.max(this.max, this.target * 2)
      if (this.fill > max) { const drop = this.fill - this.target; this.read = (this.read + drop) % this.size; this.fill -= drop }
      if (this.buffering && this.fill >= this.target) this.buffering = false
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0], left = out[0], right = out[1] || out[0]
    if (this.buffering) return true
    // Once per block: steer toward the target level (smoothed, so the speed never jumps).
    const error = (this.fill - this.target) / this.target
    const wanted = 1 + Math.max(-0.003, Math.min(0.003, error * 0.006))
    this.ratio += (wanted - this.ratio) * 0.02
    for (let i = 0; i < left.length; i++) {
      if (this.fill < 4) {
        // Underrun after playback started: wait for a bigger cushion next time.
        if (this.played) this.target = Math.min(this.ceiling, Math.round(this.target * 1.5 / 2) * 2)
        this.buffering = true; this.frac = 0; left.fill(0, i); if (right !== left) right.fill(0, i); break
      }
      this.played = true
      const next = (this.read + 2) % this.size, a = this.frac
      left[i] = this.ring[this.read] * (1 - a) + this.ring[next] * a
      right[i] = this.ring[(this.read + 1) % this.size] * (1 - a) + this.ring[(next + 1) % this.size] * a
      this.frac += this.ratio
      while (this.frac >= 1) { this.read = (this.read + 2) % this.size; this.fill -= 2; this.frac -= 1 }
    }
    return true
  }
}
registerProcessor('pcm-player', PcmPlayer)
