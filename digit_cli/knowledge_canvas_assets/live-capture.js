// Emit short, local 16 kHz frames. Do not retain, play, or upload the microphone.
class DigitLiveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(1280);
    this.offset = this.phase = this.sum = this.count = 0;
  }

  process(inputs) {
    for (const sample of inputs[0]?.[0] || []) {
      this.phase += 16000;
      this.sum += sample;
      this.count += 1;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.buffer[this.offset++] = this.sum / this.count;
      this.sum = this.count = 0;
      if (this.offset === this.buffer.length) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Float32Array(1280);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("digit-live-capture", DigitLiveCapture);
