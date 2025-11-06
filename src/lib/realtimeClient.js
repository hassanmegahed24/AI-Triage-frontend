// frontend/src/lib/realtimeClient.js
// Minimal, reliable WebRTC client for OpenAI Realtime (audio + text).
// - Waits for ICE gathering before POSTing SDP
// - Adds recvonly (remote TTS) + sendonly (your mic) transceivers
// - Sets up DataChannel for control/messages
// - Safely attaches remote audio to a hidden <audio> element
// - Provides speak(), sendText(), startMic(), stopMic(), disconnect()

export function createRealtimeClient() {
    let pc = null;              // RTCPeerConnection
    let dc = null;              // RTCDataChannel
    let micStream = null;       // MediaStream from getUserMedia
    let onEvent = null;         // optional event sink for React to inspect raw events
    let dcOpenResolve = null;   // resolve when DataChannel opens
    let dcOpenPromise = new Promise((res) => (dcOpenResolve = res));
  
    // Hidden <audio> element to play the model's voice
    let audioEl = null;
  
    // ---------- tiny event helper ----------
    function emit(ev) {
      if (onEvent) onEvent(ev);
    }
  
    // Wait for ICE gathering to complete before we send our SDP to OpenAI.
    function waitForIceGatheringComplete(pc) {
      if (pc.iceGatheringState === "complete") return Promise.resolve();
      return new Promise((resolve) => {
        function check() {
          if (pc.iceGatheringState === "complete") {
            pc.removeEventListener("icegatheringstatechange", check);
            resolve();
          }
        }
        pc.addEventListener("icegatheringstatechange", check);
      });
    }
  
    // Ensure we have a playback sink for the remote audio track
    function ensureAudioElement() {
      if (audioEl) return audioEl;
      const el = document.createElement("audio");
      el.id = "openai-remote-audio";
      el.autoplay = true;
      el.playsInline = true;
      el.muted = false;              // we WANT to hear the model
      el.style.display = "none";     // keep UI clean; this is just a sink
      document.body.appendChild(el);
      audioEl = el;
      return el;
    }
  
    async function connect({ token, model }) {
      // 1) Create PeerConnection (no STUN/TURN needed for OpenAI)
      pc = new RTCPeerConnection();
  
      // 2) Remote audio -> our hidden <audio> sink
      const sink = ensureAudioElement();
      pc.ontrack = (e) => {
        const stream = e.streams[0];
        sink.srcObject = stream;
        // Some browsers require a user gesture before play() resolves
        sink.play().catch(() => {
          // User will click buttons (Connect / Start Mic), which usually satisfies autoplay.
        });
      };
  
      // 3) DataChannel for control + server events
      dc = pc.createDataChannel("oai-events");
      dc.onopen = () => {
        emit({ type: "dc.open" });
        if (dcOpenResolve) dcOpenResolve();
      };
      dc.onmessage = (e) => {
        // Realtime sends JSON events; also handle plain strings defensively
        try {
          const msg = JSON.parse(e.data);
          emit({ type: "dc.message", data: msg });
        } catch {
          emit({ type: "dc.message", data: e.data });
        }
      };
      dc.onerror = (err) => emit({ type: "dc.error", error: err });
      dc.onclose = () => emit({ type: "dc.close" });
  
      // 4) Transceivers: one recvonly (model speaks), one sendonly (your mic)
      pc.addTransceiver("audio", { direction: "recvonly" }); // TTS from model
      pc.addTransceiver("audio", { direction: "sendonly" }); // your mic stream
  
      // 5) Create local offer and wait for full ICE
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc);
  
      // 6) POST our SDP to OpenAI Realtime; receive answer SDP
      const SDP_URL = `https://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
      const res = await fetch(SDP_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/sdp",
          // This header is required for the Realtime beta
          "OpenAI-Beta": "realtime=v1",
        },
        body: pc.localDescription.sdp,
      });
  
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`SDP exchange failed: ${res.status} ${text}`);
      }
  
      const answerSdp = await res.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
  
      emit({ type: "connected" });
    }
  
    async function startMic() {
        if (!pc) throw new Error("connect() first");
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const track = stream.getAudioTracks()[0];
        micStream = stream;
      
        // Prefer the pre-created sendonly audio transceiver
        const tx = pc.getTransceivers().find(
          (t) => t.sender && t.sender.track == null && t.receiver.track == null && t.direction === "sendonly" && t.mid != null
        ) || pc.getTransceivers().find((t) => t.direction.includes("send") && t.sender?.track?.kind === "audio");
      
        if (tx && tx.sender) {
          await tx.sender.replaceTrack(track);
        } else {
          // Fallback if we didn’t find it for some reason
          pc.addTrack(track, stream);
        }
      
        emit({ type: "mic.start" });
      }
      
  
    function stopMic() {
      if (micStream) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        emit({ type: "mic.stop" });
      }
    }
  
    function disconnect() {
      try {
        stopMic();
        if (dc && dc.readyState === "open") dc.close();
        if (pc) pc.close();
      } finally {
        pc = null;
        dc = null;
        emit({ type: "disconnected" });
      }
    }
  
    function setOnEvent(fn) {
      onEvent = fn;
    }
  
    // Helper to send JSON control messages over the DataChannel
    function sendJSON(obj) {
      if (!dc || dc.readyState !== "open") {
        throw new Error("DataChannel not open");
      }
      dc.send(JSON.stringify(obj));
    }
  
    // Ask the model to respond with BOTH spoken audio AND text.
    // (Your token/session should already configure voice + audio format.)
    function speak(text) {
      if (!dc || dc.readyState !== "open") {
        throw new Error("DataChannel not open");
      }
      sendJSON({
        type: "response.create",
        response: {
          // IMPORTANT: 'audio' alone is invalid; must be ["audio","text"]
          modalities: ["audio", "text"],
          instructions: text,
        },
      });
    }
  
    // Ask the model to respond with TEXT only (no audio).
    function sendText(text) {
      if (!dc || dc.readyState !== "open") {
        throw new Error("DataChannel not open");
      }
      sendJSON({
        type: "response.create",
        response: {
          modalities: ["text"],
          instructions: text,
        },
      });
    }
  
    // Allows React code to await the DC open before sending anything
    async function waitUntilReady() {
      await dcOpenPromise;
    }
  
    return {
      connect,
      startMic,
      stopMic,
      disconnect,
      setOnEvent,
      sendText,
      speak,
      waitUntilReady,
    };
  }
  