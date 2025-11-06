// audio-worklet-processor.js
class PCM16Processor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.port.onmessage = (e) => {
        // not used here; keeping for symmetry
      };
    }
  
    // Convert Float32 [-1,1] -> signed 16-bit LE bytes
    floatTo16BitPCM(input) {
      const buffer = new ArrayBuffer(input.length * 2);
      const view = new DataView(buffer);
      let offset = 0;
      for (let i = 0; i < input.length; i++, offset += 2) {
        let s = Math.max(-1, Math.min(1, input[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true); // little-endian
      }
      return new Uint8Array(buffer);
    }
  
    process(inputs) {
      const input = inputs[0];
      if (!input || input.length === 0) return true;
  
      // mono or first channel
      const ch0 = input[0];
      if (!ch0) return true;
  
      const pcm16 = this.floatTo16BitPCM(ch0);
      // send to main thread
      this.port.postMessage(pcm16);
  
      return true;
    }
  }
  
  registerProcessor('pcm16-processor', PCM16Processor);
  