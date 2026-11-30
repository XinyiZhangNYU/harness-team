// Voice input (docs/VOICE_INPUT_DESIGN.md §12): runs in the page's audio thread. Mixes the microphone to mono and hands
// it to the page in blocks of 2048 frames (about 40 ms), with the block's loudness (RMS) for the microphone's animation.
// Plain JavaScript without imports: loaded with audioWorklet.addModule from the page's own origin.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(2048);
    this.n = 0;
    this.squares = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (channels && channels.length) {
      const frames = channels[0].length;
      const k = channels.length;
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < k; c++) s += channels[c][i];
        s /= k;
        this.block[this.n++] = s;
        this.squares += s * s;
        if (this.n === this.block.length) {
          this.port.postMessage({ samples: this.block, level: Math.sqrt(this.squares / this.n) }, [this.block.buffer]);
          this.block = new Float32Array(2048);
          this.n = 0;
          this.squares = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('ht-voice-capture', VoiceCapture);
