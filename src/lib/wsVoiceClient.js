/* eslint-disable no-console */

// Model output PCM sample rate (what the Realtime API returns in response.audio.delta)
const MODEL_OUTPUT_SAMPLE_RATE = 25600; // adjust if your server returns a different rate

// ---- helpers: PCM & resampling ----
function floatTo16BitPCM(float32Array) {
  const out = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    let s = Math.max(-1, Math.min(1, float32Array[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function int16ToFloat32(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) out[i] = int16[i] / 0x8000;
  return out;
}

function int16ToBase64(int16) {
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToInt16(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

// Linear resample Float32Array from srcRate -> dstRate
function resampleLinear(f32, srcRate, dstRate) {
  if (!f32 || srcRate === dstRate) return f32;
  const ratio = srcRate / dstRate;
  const newLen = Math.max(1, Math.round(f32.length / ratio));
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const p = i * ratio;
    const i0 = Math.floor(p);
    const i1 = Math.min(i0 + 1, f32.length - 1);
    const frac = p - i0;
    out[i] = (1 - frac) * f32[i0] + frac * f32[i1];
  }
  return out;
}

export function createWsVoiceClient({ apiBase, onEvent, context }) {

  // --- tiny VAD tracking for debounce ---
  let lastVoiceAt = 0;                // timestamp of last detected voice energy
  const THRESHOLD = 0.042;        // same threshold  used in onaudioprocess

  // fallback API base
  const defaultApiBase =
    (typeof process !== "undefined" && process?.env?.REACT_APP_API_BASE) ||
    `${window.location.protocol}//${window.location.hostname}:8000`;

  // event plumbing
  let onEventHandler = onEvent || null;
  function setOnEvent(fn) {
    onEventHandler = fn;
  }
  function emit(ev) {
    if (onEventHandler) onEventHandler(ev);
  }

  // WS lifecycle
  let ws = null;
  let wsReadyPromise = null;
  let wsReadyResolve = null;
  let sessionContext = { ...(context || {}) };
  let contextSent = false;

  function buildSessionContextMessage() {
    if (!sessionContext || !sessionContext.patient_id) return null;
    const payload = {
      type: "session.context",
      patient_id: sessionContext.patient_id,
      doctor_id: sessionContext.doctor_id || undefined,
      locale: sessionContext.locale || "en",
      consent: typeof sessionContext.consent === "boolean" ? sessionContext.consent : Boolean(sessionContext.consent),
    };
    if (sessionContext.snapshot !== undefined) payload.snapshot = sessionContext.snapshot;
    if (sessionContext.notes !== undefined && sessionContext.notes !== null && sessionContext.notes !== "") {
      payload.notes = sessionContext.notes;
    }
    Object.keys(payload).forEach((key) => {
      if (payload[key] === undefined) delete payload[key];
    });
    return payload;
  }

  function sendSessionContextMessage() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload = buildSessionContextMessage();
    if (!payload) return;
    try {
      ws.send(JSON.stringify(payload));
      contextSent = true;
    } catch (e) {
      console.warn("Failed to send session context", e);
    }
  }

  function waitForOpen() {
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();
    if (!wsReadyPromise) wsReadyPromise = new Promise((res) => (wsReadyResolve = res));
    return wsReadyPromise;
  }

  // Single AudioContext for mic + playback
  let audioContext = null;
  function ensureAudioContext() {
    if (!audioContext) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioContext = new AC(); // let the browser choose the best rate (often 48000)
    }
    return audioContext;
  }

  // ---- Mic capture ----
  let mediaStream = null;
  let sourceNode = null;
  let processorNode = null;
  let micActive = false;

  function stopMic() {
    if (!micActive) return;
    micActive = false;
    try {
      if (processorNode) {
        processorNode.onaudioprocess = null;
        processorNode.disconnect();
      }
    } catch {}
    try {
      if (sourceNode) sourceNode.disconnect();
    } catch {}
    try {
      if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
    } catch {}
    processorNode = null;
    sourceNode = null;
    mediaStream = null;
    emit({ type: "mic.stop" });
  }

  // ---- Playback ----
  let playProcessor = null;
  let playQueue = []; // Float32 chunks at ctx.sampleRate
  let playing = false;
  let activeResponseId = null;    // response currently being rendered by TTS
  const pendingResponseIds = new Set(); // track for cleanup if multiple overlap
  const cancelledResponseIds = new Set(); // ignore audio for responses we already barged

  function stopPlaybackNow() {
    try {
      if (playProcessor) playProcessor.disconnect();
    } catch {}
    playProcessor = null;
    playing = false;
    playQueue.length = 0;
    emit({ type: "playback.stopped" });
  }

  function startPlaybackIfNeeded() {
    if (playing) return;
    const ctx = ensureAudioContext();
    playProcessor = ctx.createScriptProcessor(2048, 1, 1);
    emit({ type: "playback.start" });
    playProcessor.onaudioprocess = (e) => {
      const out = e.outputBuffer.getChannelData(0);
      let offset = 0;
      while (offset < out.length) {
        if (!playQueue.length) {
          for (let i = offset; i < out.length; i++) out[i] = 0;
          break;
        }
        const chunk = playQueue[0];
        const writeLen = Math.min(chunk.length, out.length - offset);
        out.set(chunk.subarray(0, writeLen), offset);
        if (writeLen < chunk.length) playQueue[0] = chunk.subarray(writeLen);
        else playQueue.shift();
        offset += writeLen;
      }
    };
    playProcessor.connect(ctx.destination);
    playing = true;
  }

  function stopPlaybackIfIdleSoon() {
    setTimeout(() => {
      if (!playQueue.length && playProcessor) {
        try {
          playProcessor.disconnect();
        } catch {}
        playProcessor = null;
        playing = false;
        emit({ type: "playback.stopped" });
      }
    }, 250);
  }

  function enqueuePcm16Base64(b64) {
    try {
      const i16 = base64ToInt16(b64);
      const f32_model = int16ToFloat32(i16); // at MODEL_OUTPUT_SAMPLE_RATE
      const ctx = ensureAudioContext();
      const f32_ctx = resampleLinear(f32_model, MODEL_OUTPUT_SAMPLE_RATE, ctx.sampleRate);
      playQueue.push(f32_ctx);
      emit({
        type: "playback.enqueue",
        samples: f32_ctx.length,
        queue: playQueue.length,
        ctxRate: ctx.sampleRate,
      });
      startPlaybackIfNeeded();
    } catch (e) {
      console.warn("decode/enqueue fail:", e);
      emit({ type: "playback.decode.error", error: e });
    }
  }

  // ---- Barge-in ----
  function bargeIn() {
    const hasActive = Boolean(activeResponseId) || pendingResponseIds.size > 0;
    if (!hasActive) {
      stopPlaybackNow();
      return;
    }

    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        const fallbackId =
          activeResponseId ||
          (pendingResponseIds.size ? Array.from(pendingResponseIds).pop() : null);
        if (fallbackId) {
          cancelledResponseIds.add(fallbackId);
          ws.send(JSON.stringify({ type: "response.cancel", response_id: fallbackId }));
          pendingResponseIds.delete(fallbackId);
          if (activeResponseId === fallbackId) activeResponseId = null;
        } else {
          ws.send(JSON.stringify({ type: "response.cancel" }));
        }
      } catch {}
    }
    // Stop any current/queued TTS immediately
    stopPlaybackNow();
  }

  async function startMic() {
    // Hard barge-in right before we start capturing
    bargeIn();
    // --------------------------------------------

    if (micActive) return;
    const ctx = ensureAudioContext();
    // (…rest of your startMic remains unchanged…)

    
    
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    sourceNode = ctx.createMediaStreamSource(mediaStream);

    // NOTE: ScriptProcessorNode is deprecated, but still widely supported.
    // will migrate to AudioWorklet later.
    processorNode = ctx.createScriptProcessor(2048, 1, 1);
    micActive = true;

    // Simple VAD for barge-in if speech appears while TTS is speaking
    let vadTriggeredThisTurn = false;

    processorNode.onaudioprocess = (e) => {

      if (!micActive) return;
      if (!playing && vadTriggeredThisTurn) vadTriggeredThisTurn = false;
      const input = e.inputBuffer.getChannelData(0);

      // Tiny VAD: compute RMS
      
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / input.length);
      if (rms > THRESHOLD) lastVoiceAt = Date.now();

      // If we detect voice and playback is ongoing, cancel it immediately
      if (!vadTriggeredThisTurn && playing && rms > THRESHOLD) {
        vadTriggeredThisTurn = true;
        bargeIn();
      }

      // Encode and send audio chunk
      const pcm16 = floatTo16BitPCM(input);
      const b64 = int16ToBase64(pcm16);
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (!contextSent) sendSessionContextMessage();
        if (contextSent) ws.send(JSON.stringify({ type: "audio.append", audio: b64 }));
      }
    };

    sourceNode.connect(processorNode);
    processorNode.connect(ctx.destination);

   
    emit({ type: "mic.started" });
  }

  async function stopAndAsk() {
    // stop streaming first
    stopMic();
  
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
  
    // Wait for ~350ms of quiet before committing/asking the model to speak
    const DEBOUNCE_MS = 350;
    const MAX_WAIT_MS = 1200;         // safety cap
    const start = Date.now();
    while (Date.now() - lastVoiceAt < DEBOUNCE_MS && Date.now() - start < MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, 25));
    }
  
    try {
      ws.send(JSON.stringify({ type: "audio.commit" }));
      ws.send(JSON.stringify({
        type: "response.create",
        response: { modalities: ["audio", "text"] }
      }));
      emit({ type: "request.sent" });
    } catch (e) {
      console.error("stopAndAsk error:", e);
    }
  }

  // ---- WS connect / routing ----
  async function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    const base = (apiBase || defaultApiBase).replace(/\/$/, "");
    const wsUrl = `${base}/realtime/ws`;
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      contextSent = false;
      sendSessionContextMessage();
      emit({ type: "ws.open" });
      if (wsReadyResolve) {
        wsReadyResolve();
        wsReadyResolve = null;
        wsReadyPromise = null;
      }
    };
    ws.onerror = (e) => emit({ type: "ws.error", error: e });
    ws.onclose = (e) => {
      emit({ type: "ws.close", e });
      stopPlaybackNow();
      stopMic();
      wsReadyPromise = null;
      wsReadyResolve = null;
      contextSent = false;
    };
    ws.onmessage = (msg) => {
      let ev;
      try {
        ev = JSON.parse(msg.data);
      } catch {
        return;
      }
      emit(ev);
      if (ev.type === "response.audio.delta") {
        if (ev.response_id) {
          pendingResponseIds.add(ev.response_id);
          activeResponseId = ev.response_id;
        }
        if (ev.delta && (!ev.response_id || !cancelledResponseIds.has(ev.response_id))) {
          enqueuePcm16Base64(ev.delta);
        }
      }
      if (ev.type === "response.output_audio_buffer.delta") {
        const rid = ev.response_id || ev.buffer_id || ev.output_audio_buffer_id;
        if (rid) {
          pendingResponseIds.add(rid);
          activeResponseId = rid;
        }
        if (ev.delta && (!rid || !cancelledResponseIds.has(rid))) {
          enqueuePcm16Base64(ev.delta);
        }
      }

      // When the server completes/stops the audio buffer, wind down playback
      if (
        ev.type === "response.done" ||
        ev.type === "response.completed" ||
        ev.type === "response.output_audio_buffer.commit" ||
        ev.type === "response.output_audio_buffer.stopped"
      ) {
        if (ev.response_id) {
          pendingResponseIds.delete(ev.response_id);
          cancelledResponseIds.delete(ev.response_id);
          if (activeResponseId === ev.response_id) activeResponseId = null;
        } else if (!pendingResponseIds.size) {
          activeResponseId = null;
        }
        stopPlaybackIfIdleSoon();
      }

      if (ev.type === "response.created" && ev.response?.id) {
        pendingResponseIds.add(ev.response.id);
        cancelledResponseIds.delete(ev.response.id);
        activeResponseId = ev.response.id;
      }
      if (
        (ev.type === "response.cancelled" || ev.type === "response.canceled") &&
        (ev.response_id || ev.cancelled_response_id)
      ) {
        const rid = ev.response_id || ev.cancelled_response_id;
        pendingResponseIds.delete(rid);
        cancelledResponseIds.add(rid);
        if (activeResponseId === rid) activeResponseId = null;
        stopPlaybackIfIdleSoon();
      }
      if (ev.type === "error" && ev.error?.response_id) {
        pendingResponseIds.delete(ev.error.response_id);
        if (activeResponseId === ev.error.response_id) activeResponseId = null;
      }
    };
  }

  function disconnect() {
    try {
      stopMic();
    } catch {}
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
      contextSent = false;
    }
  }

  function createResponseWithText(text) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!contextSent) sendSessionContextMessage();
    if (!contextSent) return;
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: { modalities: ["audio", "text"], instructions: text },
      })
    );
  }
  function sendText(text) {
    createResponseWithText(text);
  }

  function setContextState(nextCtx = {}) {
    sessionContext = { ...(nextCtx || {}) };
    if (ws && ws.readyState === WebSocket.OPEN) {
      contextSent = false;
      sendSessionContextMessage();
    }
  }

  return {
    connect,
    disconnect,
    waitForOpen,
    startMic,
    stopMic,
    stopAndAsk,
    sendText,
    createResponseWithText,
    setOnEvent,
    setContext: setContextState,
  };
}
