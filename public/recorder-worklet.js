// public/recorder-worklet.js
class PCM16Processor extends AudioWorkletProcessor {
    constructor() {
      super();
      this._buffer = [];
      this._frameSamples = 480; // ~10ms @ 48kHz; adjust as needed
    }
  
    // Convert [-1,1] float to 16-bit PCM and return base64
    _floatTo16BitBase64(channelData) {
      const len = channelData.length;
      const buf = new ArrayBuffer(len * 2);
      const view = new DataView(buf);
      for (let i = 0; i < len; i++) {
        let s = Math.max(-1, Math.min(1, channelData[i]));
        view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
      // base64 encode
      let binary = "";
      const bytes = new Uint8Array(buf);
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }
  
    process(inputs) {
      const input = inputs[0];
      if (!input || input.length === 0) return true;
      const channelData = input[0]; // mono
      if (!channelData) return true;
  
      // send in chunks ~10ms
      for (let i = 0; i < channelData.length; i += this._frameSamples) {
        const slice = channelData.subarray(i, i + this._frameSamples);
        const b64 = this._floatTo16BitBase64(slice);
        this.port.postMessage({ type: "pcm16", audio: b64 });
      }
      return true;
    }
  }
  
  registerProcessor("pcm16-processor", PCM16Processor);
  