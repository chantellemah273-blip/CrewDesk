class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.samples = new Int16Array(320)
    this.index = 0
    this.phase = 0
    this.sum = 0
    this.count = 0
    this.energy = 0
    this.previousSample = 0
    this.highPass = 0
    this.highPassDecay = Math.exp(-2 * Math.PI * 80 / sampleRate)
  }

  process(inputs) {
    const mono = inputs[0]?.[0]
    if (!mono) return true
    for (const sample of mono) {
      this.highPass = this.highPassDecay * (this.highPass + sample - this.previousSample)
      this.previousSample = sample
      this.sum += this.highPass
      this.count++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      const value = Math.max(-1, Math.min(1, this.sum / this.count))
      this.samples[this.index++] = Math.round(value * (value < 0 ? 32768 : 32767))
      this.energy += value * value
      this.sum = 0
      this.count = 0
      if (this.index === this.samples.length) {
        this.port.postMessage({ pcm: this.samples.buffer, level: Math.sqrt(this.energy / this.index) }, [this.samples.buffer])
        this.samples = new Int16Array(320)
        this.index = 0
        this.energy = 0
      }
    }
    return true
  }
}

registerProcessor('voice-capture', VoiceCapture)
