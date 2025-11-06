class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.buffer = [];
      this.samplesPerChunk = 16000; // ~1s at 16 kHz mono
    }
  
    // Convert float [-1,1] to 16-bit PCM (little-endian) base64
    toPCM16Base64(float32) {
      const pcm = new Int16Array(float32.length);
      for (let i = 0; i < float32.length; i++) {
        let s = Math.max(-1, Math.min(1, float32[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      // to base64
      const u8 = new Uint8Array(pcm.buffer);
      let bin = "";
      for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
      return btoa(bin);
    }
  
    process(inputs) {
      const input = inputs[0];
      if (input && input[0]) {
        // mono channel
        const mono = input[0];
        // Accumulate until chunk
        this.buffer.push(Float32Array.from(mono));
        let total = 0;
        for (const b of this.buffer) total += b.length;
  
        if (total >= this.samplesPerChunk) {
          // concat
          const merged = new Float32Array(total);
          let offset = 0;
          for (const b of this.buffer) {
            merged.set(b, offset);
            offset += b.length;
          }
          this.buffer = [];
          const base64 = this.toPCM16Base64(merged);
          this.port.postMessage({ type: "chunk", audio: base64 });
        }
      }
      return true;
    }
  }
  
  registerProcessor("pcm-processor", PCMProcessor);
  