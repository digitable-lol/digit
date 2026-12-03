// One bounded buffer per user-initiated capture. No playback and no network here.
class DigitVoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.samples = new Float32Array(Math.floor(sampleRate * options.processorOptions.seconds));
    this.count = 0;
    this.done = false;
    this.port.onmessage = () => this.finish();
  }

  finish() {
    if (this.done) return;
    this.done = true;
    const data = this.samples.slice(0, this.count);
    this.port.postMessage(data, [data.buffer]);
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!this.done && channel) {
      const count = Math.min(channel.length, this.samples.length - this.count);
      this.samples.set(channel.subarray(0, count), this.count);
      this.count += count;
      if (this.count === this.samples.length) this.finish();
    }
    return !this.done;
  }
}

registerProcessor("digit-voice-capture", DigitVoiceCapture);
