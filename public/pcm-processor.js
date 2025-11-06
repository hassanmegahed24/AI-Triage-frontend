// frontend/public/pcm-processor.js
// An AudioWorklet that converts incoming Float32 mono audio into PCM16 little-endian chunks.

class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this._chunk = []; // collect a few frames to form a packet
    }
  
    process(inputs, outputs) {
      const input = inputs[0];
      if (!input || input.length === 0) return true;
      const channel = input[0]; // mono
  
      // Convert Float32 [-1,1] to Int16 LE
      const pcm = new Uint8Array(channel.length * 2);
      let o = 0;
      for (let i = 0; i < channel.length; i++) {
        let s = Math.max(-1, Math.min(1, channel[i]));
        s = s < 0 ? s * 0x8000 : s * 0x7fff;
        const val = s | 0;
        pcm[o++] = val & 0xff;
        pcm[o++] = (val >> 8) & 0xff;
      }
  
      // Post each render quantum (128 frames @ 48kHz ~ 2.67ms) — tiny packets, but OK for MVP.
      this.port.postMessage({ type: "chunk", payload: pcm }, [pcm.buffer]);
      return true;
    }
  }
  
  registerProcessor("pcm-processor", PCMProcessor);
  