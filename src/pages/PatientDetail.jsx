import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { createWsVoiceClient } from "../lib/wsVoiceClient";

const STATIC_PATIENTS = {
  a1: {
    name: "Sarah Johnson",
    meta: "45 yrs, Female • Patient ID: SJ12345",
    complaint:
      "Patient reports persistent headaches for the past two weeks, accompanied by occasional dizziness. Worse in afternoons. No visual disturbances or nausea. Increased stress at work.",
    lastVisit: {
      date: "September 22, 2025 – 02:30 PM",
      type: "Follow-up Visit",
      assessment: "Tension headaches – improving with conservative management",
      treatment: "Stress management, PRN ibuprofen",
      notes:
        "Improvement after stress management techniques. Headaches reduced from daily to 2–3 times/week with good relief from ibuprofen.",
    },
  },
  b1: {
    name: "Priya Nair",
    meta: "36 yrs, Female • Patient ID: PN88420",
    complaint:
      "Allergy flare-up and sinus pressure for 5 days. Worse in mornings. No fever. OTC antihistamines with mild relief.",
    lastVisit: {
      date: "July 02, 2025 – 11:10 AM",
      type: "Initial Consult",
      assessment: "Seasonal allergic rhinitis",
      treatment: "Daily antihistamine, saline rinse",
      notes:
        "Trigger avoidance advised; follow up if symptoms persist beyond 2 weeks.",
    },
  },
};

const buildFallbackPatient = (pidParam) => {
  const base = STATIC_PATIENTS[pidParam] || STATIC_PATIENTS.a1;
  if (!base) {
    return {
      id: pidParam,
      name: `Patient ${pidParam ?? ""}`.trim(),
      meta: pidParam ? `Patient ID: ${pidParam}` : "Patient",
      complaint: "",
      lastVisit: {
        date: "",
        type: "",
        assessment: "",
        treatment: "",
        notes: "",
      },
      soap: [],
    };
  }
  const idMatch = base.meta?.match(/Patient ID:\s*([^\s•]+)/i);
  const patientId = idMatch?.[1] || pidParam;
  return {
    id: patientId,
    name: base.name,
    meta: base.meta,
    complaint: base.complaint,
    lastVisit: { ...base.lastVisit },
    soap: Array.isArray(base.soap) ? [...base.soap] : [],
  };
};

const OPTS = [
  { id: "upload", icon: "📤", title: "Upload Conversation", sub: "File type (mp4, etc.)" },
  { id: "recap", icon: "💬", title: "Recap Call", sub: "Chat with AI and summarize" },
  { id: "voice", icon: "🎙️", title: "Voice Record", sub: "Dictate notes in real-time" },
  { id: "call", icon: "📞", title: "Commence Call", sub: "Call the patient directly" },
];

const formatDateTime = (value) => {
  if (!value) return "";
  try {
    const normalized = typeof value === "string" ? value.replace(" ", "T") : value;
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
  } catch (e) {
    return String(value);
  }
};

const TOOL_ITEM_TYPES = new Set(["tool_call", "function_call"]);

function extractToolCallIdFromEvent(ev) {
  if (!ev || typeof ev !== "object") return null;

  const candidates = [];
  const pushCandidate = (val) => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) candidates.push(trimmed);
    }
  };

  pushCandidate(ev.tool_call_id);

  if (typeof ev.type === "string" && ev.type.toLowerCase().includes("tool")) {
    pushCandidate(ev.call_id);
  }

  if (ev.item && typeof ev.item === "object") {
    const item = ev.item;
    pushCandidate(item.tool_call_id);
    pushCandidate(item.call_id);
    if (TOOL_ITEM_TYPES.has(item.type)) pushCandidate(item.id);
    if (item.delta && typeof item.delta === "object") {
      pushCandidate(item.delta.tool_call_id);
      pushCandidate(item.delta.call_id);
    }
  }

  if (Array.isArray(ev.items)) {
    for (const item of ev.items) {
      if (!item || typeof item !== "object") continue;
      pushCandidate(item.tool_call_id);
      pushCandidate(item.call_id);
      if (TOOL_ITEM_TYPES.has(item.type)) pushCandidate(item.id);
    }
  }

  if (ev.delta && typeof ev.delta === "object") {
    pushCandidate(ev.delta.tool_call_id);
    if (typeof ev.type === "string" && ev.type.toLowerCase().includes("tool")) {
      pushCandidate(ev.delta.call_id);
    }
  }

  if (ev.data && typeof ev.data === "object") {
    pushCandidate(ev.data.tool_call_id);
  }

  return candidates.find(Boolean) || null;
}

export default function PatientDetail() {
  // === Realtime state (for Voice panel) ===
  const [wsVoice, setWsVoice] = useState(null);
  const [vStatus, setVStatus] = useState("idle"); // idle | connecting | connected | mic
  const [lastEvent, setLastEvent] = useState(null);
  const [sessionId, setSessionId] = useState(null);
  const toolCallIdsRef = useRef(new Set());
  const [latestToolCallId, setLatestToolCallId] = useState(null);
  const prevSessionIdRef = useRef(null);
  const lastToolSessionRef = useRef(null);

  const API_BASE =
    process.env.REACT_APP_API_BASE ||
    `${window.location.protocol}//${window.location.hostname}:8000`;

  const resetToolCallState = useCallback(() => {
    toolCallIdsRef.current = new Set();
    lastToolSessionRef.current = null;
    setLatestToolCallId(null);
  }, []);

  const noteToolCallId = useCallback(
    (candidateId) => {
      if (!candidateId) return;
      const normalized = String(candidateId).trim();
      if (!normalized) return;
      if (!toolCallIdsRef.current.has(normalized)) {
        toolCallIdsRef.current.add(normalized);
      }
      lastToolSessionRef.current = sessionId || null;
      setLatestToolCallId((prev) => (prev === normalized ? prev : normalized));
    },
    [sessionId]
  );

  useEffect(() => {
    const prev = prevSessionIdRef.current;
    if (!sessionId) {
      resetToolCallState();
    } else if (prev && prev !== sessionId) {
      resetToolCallState();
    }
    prevSessionIdRef.current = sessionId || null;
  }, [sessionId, resetToolCallState]);

  useEffect(
    () => () => {
      resetToolCallState();
    },
    [resetToolCallState]
  );

  // Keep SOAP preview (backend emits ui.soap.preview and GET /live-notes can also carry it)
  const [soapPreview, setSoapPreview] = useState(null);
  const voiceContextRef = useRef({});
  const liveNotesRef = useRef("");
  const lastSoapPayloadRef = useRef(null);

  function ensureClient() {
    if (!wsVoice) {
      const c = createWsVoiceClient({ apiBase: API_BASE, context: voiceContextRef.current });
      c.setOnEvent((ev) => {
        setLastEvent(ev);
        const toolId = extractToolCallIdFromEvent(ev);
        if (toolId) noteToolCallId(toolId);
        if (ev.type === "session.id" && ev.session_id) setSessionId(ev.session_id);
        if (ev.type === "ws.open") setVStatus("connected");
        if (ev.type === "ws.error" || ev.type === "ws.close") {
          setVStatus("idle");
          resetToolCallState();
        }
        if (ev.type === "playback.start") console.debug("[WS-AUDIO] playback started");
        if (ev.type === "playback.enqueue")
          console.debug("[WS-AUDIO] +", ev.samples, "samples; q=", ev.queue);
        if (ev.type === "playback.stopped") console.debug("[WS-AUDIO] playback stopped");
        if (ev.type === "ui.soap.preview") {
          // ev.soap has { subjective, objective, assessment, plan }
          setSoapPreview(ev.soap);
          persistSoapPreview(ev.soap);
        }
        if (ev.type === "ui.observation.preview") {
          const payload = ev.payload || ev;
          const previewNotes =
            (typeof payload?.notes === "string" && payload.notes) ||
            (typeof payload?.observation === "string" ? payload.observation : "");
          liveNotesRef.current = previewNotes || "";
          setLiveNotes(previewNotes || "");
        }
      });
      setWsVoice(c);
      return c;
    }
    if (voiceContextRef.current && typeof wsVoice.setContext === "function") {
      wsVoice.setContext(voiceContextRef.current);
    }
    return wsVoice;
  }

  async function handleConnectWs() {
    try {
      const c = ensureClient();
      resetToolCallState();
      setVStatus("connecting");
      await c.connect();
      // flips to "connected" on ws.open
    } catch (e) {
      console.error("WS connect failed:", e);
      setVStatus("idle");
      alert("WebSocket connect failed. See console.");
    }
  }

  async function handleStartMicWs() {
    try {
      const c = ensureClient();
      await c.waitForOpen(); // guarantees OPEN
      await c.startMic();
      setVStatus("mic");
    } catch (e) {
      console.error("startMic failed:", e);
      alert("Mic failed (permissions or WS not ready).");
    }
  }

  function handleStopAndAsk() {
    const c = ensureClient();
    c.stopAndAsk(); // flush + commit + response.create
    setVStatus("connected");
  }

  function handleStopMicWs() {
    const c = ensureClient();
    c.stopMic();
    setVStatus("connected");
  }

  function handleSendTextWs() {
    const text = prompt("Send a quick instruction to the agent:");
    if (!text) return;
    const c = ensureClient();
    c.sendText(text);
  }

  function handleAskAgentToRevise() {
    const currentSession = sessionId || null;
    const lastToolSession = lastToolSessionRef.current;
    const currentId = latestToolCallId;
    const hasCurrentId = currentId && toolCallIdsRef.current.has(currentId);
    if (!hasCurrentId || !currentSession) {
      alert("No recent tool call available. Please reconnect and allow the agent to save notes before requesting a revision.");
      return;
    }
    if (lastToolSession && lastToolSession !== currentSession) {
      alert("Tool call data is from a previous session. Please reconnect before requesting a revision.");
      return;
    }
    try {
      const c = ensureClient();
      console.debug("[VOICE] revise request for tool call", currentId);
      const instructions =
        `Doctor: Please refine the latest notes and SOAP draft using the most recent tool output (call ${currentId}).`;
      c.sendText(instructions);
    } catch (e) {
      console.error("Failed to send revise request:", e);
      alert("Failed to send revise request. See console for details.");
    }
  }

  function handleHangupWs() {
    const c = ensureClient();
    c.disconnect();
    setVStatus("idle");
    resetToolCallState();
    setSessionId(null);
  }

  const { pid } = useParams();
  const [patientData, setPatientData] = useState(() => buildFallbackPatient(pid));
  const [patientSnapshot, setPatientSnapshot] = useState(null);
  const [isPatientLoading, setIsPatientLoading] = useState(false);

  const data = patientData;

  useEffect(() => {
    setPatientData(buildFallbackPatient(pid));
    setPatientSnapshot(null);
  }, [pid]);

  const patientId = useMemo(() => {
    const source = patientData?.id || pid;
    if (!source) return null;
    const match = String(source).match(/\d+/);
    return match ? match[0] : String(source);
  }, [patientData, pid]);

  const numericPatientId = useMemo(() => {
    if (!patientId) return null;
    const digits = String(patientId).match(/\d+/);
    return digits ? parseInt(digits[0], 10) : null;
  }, [patientId]);

  const locale = patientData?.locale || "en";

  useEffect(() => {
    let cancelled = false;
    const loadPatientData = async () => {
      if (!numericPatientId) return;
      const baseUrl = API_BASE.replace(/\/$/, "");
      setIsPatientLoading(true);

      try {
        await fetch(`${baseUrl}/EHR/consent?patient_id=${numericPatientId}&granted=true`).catch(() => undefined);
      } catch (err) {
        console.warn("Consent request failed", err);
      }

      try {
        const snapshotRes = await fetch(`${baseUrl}/EHR/snapshot?patient_id=${numericPatientId}`);
        if (!cancelled && snapshotRes.ok) {
          const snap = await snapshotRes.json();
          setPatientSnapshot(snap);
        }
      } catch (err) {
        console.warn("Failed to fetch patient snapshot", err);
      }

      try {
        const today = new Date().toISOString().slice(0, 10);
        const feedbackRes = await fetch(`${baseUrl}/db/patient_feedback?ymd=${today}`);
        if (!cancelled && feedbackRes.ok) {
          const rows = await feedbackRes.json();
          const match = Array.isArray(rows)
            ? rows.find((row) => String(row?.patient_id) === String(numericPatientId))
            : null;
          if (match) {
            setPatientData((prev) => {
              const fallback = buildFallbackPatient(pid);
              const nextVisit = {
                date: formatDateTime(match.datetime || match.created_at),
                type: match.feedback_type || prev?.lastVisit?.type || "Visit",
                assessment: match.treatment || prev?.lastVisit?.assessment || "",
                treatment: match.treatment || prev?.lastVisit?.treatment || "",
                notes: match.feedback || prev?.lastVisit?.notes || "",
              };
              return {
                ...fallback,
                ...prev,
                id: match.patient_id ?? prev?.id ?? fallback.id,
                name:
                  match.patient_name || prev?.name || fallback.name || `Patient ${match.patient_id}`,
                meta: `Patient ID: ${match.patient_id ?? fallback.id}`,
                complaint: match.feedback || prev?.complaint || fallback.complaint,
                lastVisit: nextVisit,
              };
            });
          }
        }
      } catch (err) {
        console.warn("Failed to fetch patient feedback", err);
      } finally {
        if (!cancelled) setIsPatientLoading(false);
      }
    };

    loadPatientData();
    return () => {
      cancelled = true;
    };
  }, [API_BASE, numericPatientId, pid]);

  const persistSoapPreview = useCallback(
    (soapPayload) => {
      if (!sessionId || typeof window === "undefined") return;
      const observationText = liveNotesRef.current || "";
      const patientPayload = {
        id: patientData?.id || patientId,
        name: patientData?.name || `Patient ${patientId ?? ""}`.trim(),
        meta: patientData?.meta || (patientId ? `Patient ID: ${patientId}` : "Patient"),
        complaint: patientData?.complaint || "",
        visitType: patientData?.lastVisit?.type || "Voice Documentation Session",
        lastVisit: patientData?.lastVisit,
      };
      const stash = {
        sessionId,
        soap: soapPayload,
        observation: observationText,
        patient: patientPayload,
        timestamp: Date.now(),
      };
      try {
        window.sessionStorage.setItem(`soapPreview:${sessionId}`, JSON.stringify(stash));
        window.sessionStorage.setItem("lastSoapSessionId", sessionId);
      } catch (err) {
        console.warn("Failed to persist SOAP preview", err);
      }

      const payloadHash = JSON.stringify({ soap: soapPayload, observation: observationText });
      if (lastSoapPayloadRef.current === payloadHash) return;
      lastSoapPayloadRef.current = payloadHash;

      const url = `/soap-note/${pid}?session_id=${encodeURIComponent(sessionId)}`;
      window.open(url, "_blank", "noopener,noreferrer");
    },
    [sessionId, patientData, patientId, pid]
  );

  const [selected, setSelected] = useState(null); // "upload" | "recap" | "voice" | "call"
  const [started, setStarted] = useState(false);

  // --- Live Notes state + polling ---
  const [liveNotes, setLiveNotes] = useState("");
  const [editingNotes, setEditingNotes] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const rawDoctorId =
    typeof window !== "undefined" && window.sessionStorage
      ? window.sessionStorage.getItem("doctorName") || undefined
      : undefined;
  const trimmedNotes = (liveNotes || "").trim();
  useEffect(() => {
    liveNotesRef.current = liveNotes;
  }, [liveNotes]);
  const fallbackSnapshot = useMemo(() => {
    if (!patientData) return null;
    return {
      patient_id: numericPatientId,
      overview: {
        name: patientData.name,
        complaint: patientData.complaint,
        last_visit: patientData.lastVisit,
      },
    };
  }, [patientData, numericPatientId]);

  const effectiveSnapshot = patientSnapshot || fallbackSnapshot;

  const voiceContext = useMemo(() => {
    const ctx = {
      patient_id: numericPatientId,
      doctor_id: rawDoctorId,
      locale,
      consent: selected === "voice" && started,
    };
    if (effectiveSnapshot) ctx.snapshot = effectiveSnapshot;
    if (trimmedNotes) ctx.notes = trimmedNotes;
    return ctx;
  }, [numericPatientId, rawDoctorId, locale, selected, started, effectiveSnapshot, trimmedNotes]);
  voiceContextRef.current = voiceContext;

  useEffect(() => {
    if (wsVoice && typeof wsVoice.setContext === "function") {
      wsVoice.setContext(voiceContext);
    }
  }, [voiceContext, wsVoice]);

  useEffect(() => {
    if (!editingNotes) {
      setNotesDraft(liveNotes);
    }
  }, [liveNotes, editingNotes]);

  useEffect(() => {
    if (!sessionId) return;
    if (vStatus === "idle") return;
    let stop = false;

    async function pull() {
      try {
        const url = `${API_BASE.replace(/\/$/, "")}/realtime/live-notes?session_id=${encodeURIComponent(sessionId)}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`GET live-notes ${res.status}`);
        const j = await res.json();

        if (!stop) {
          // Prefer latest notes field; fall back to observation legacy field
          const incomingNotes =
            typeof j.notes === "string"
              ? j.notes
              : typeof j.observation === "string"
              ? j.observation
              : "";
          liveNotesRef.current = incomingNotes;
          setLiveNotes(incomingNotes);

          // capture SOAP preview if present
          if (j.soap) {
            setSoapPreview(j.soap);
            persistSoapPreview(j.soap);
          }
        }
      } catch (e) {
        // swallow during MVP
      }
    }

    pull();
    const t = setInterval(pull, 1500); // 1.5s poll
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [API_BASE, sessionId, vStatus, persistSoapPreview]);

  async function saveEditedNotes() {
    try {
      const url = `${API_BASE.replace(/\/$/, "")}/realtime/live-notes`;
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, notes: notesDraft }),
      });
      if (!res.ok) throw new Error(`PUT live-notes ${res.status}`);
      setEditingNotes(false);
      setLiveNotes(notesDraft);
    } catch (e) {
      alert("Failed to save notes (see console).");
      console.error(e);
    }
  }

  // simple recap chat mock
  const [messages, setMessages] = useState([
    { role: "system", text: "You can chat with AI here after you start." },
  ]);
  const [chatInput, setChatInput] = useState("");
  const sendChat = (e) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    setMessages((m) => [...m, { role: "user", text: chatInput }]);
    setChatInput("");
  };

  const left = useMemo(() => {
    const displayName = data?.name || `Patient ${patientId ?? ""}`.trim();
    const initials = displayName
      .split(" ")
      .map((w) => w[0] || "")
      .join("")
      .slice(0, 2)
      .toUpperCase();
    const lastVisit = data?.lastVisit || {};
    const prevSoap = Array.isArray(data?.soap) ? data.soap : [];
    return (
      <>
        <div className="pd-breadcrumb">
          <Link to="/dashboard" className="pd-back">
            ← Back to dashboard
          </Link>
        </div>

        {isPatientLoading && (
          <div className="pd-sub" style={{ marginBottom: 12 }}>
            Loading patient data…
          </div>
        )}

        <header className="pd-header">
          <div className="pd-avatar">{initials}</div>
          <div>
            <h1 className="pd-name">{displayName}</h1>
            <div className="pd-meta">{data?.meta || (patientId ? `Patient ID: ${patientId}` : "")}</div>
          </div>
        </header>

        <div className="pd-card">
          <h3 className="pd-card-title">Chief Complaint</h3>
          <p className="pd-par">{data?.complaint || "—"}</p>
        </div>

        <div className="pd-card">
          <div className="pd-lastvisit">
            <div className="pd-lastvisit-date">{lastVisit.date || "—"}</div>
            <div className="pd-lastvisit-type">{lastVisit.type || "—"}</div>
          </div>
          <div className="pd-row">
            <div>
              <div className="pd-label">Assessment</div>
              <div className="pd-val">{lastVisit.assessment || "—"}</div>
            </div>
            <div>
              <div className="pd-label">Treatment</div>
              <div className="pd-val">{lastVisit.treatment || "—"}</div>
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <div className="pd-label">Notes</div>
            <div className="pd-val">{lastVisit.notes || "—"}</div>
          </div>
        </div>

        <div className="pd-card">
          <h3 className="pd-card-title">Previous SOAP Notes</h3>
          <div className="pd-accordion">
            {prevSoap.map((s, i) => (
              <details key={i} className="pd-acc-item">
                <summary>
                  <span>{s.date}</span>
                  <span className="pd-muted">{s.time}</span>
                </summary>
                <div className="pd-acc-body">
                  <p className="pd-par">
                    Example SOAP content for {s.date}. (Replace with real data
                    later.)
                  </p>
                </div>
              </details>
            ))}
          </div>
        </div>
      </>
    );
  }, [data, patientId, isPatientLoading]);

  const renderWorkspace = () => {
    if (!started || !selected) {
      return (
        <div className="pd-hint">
          Select an option and click <strong>Start</strong>.
        </div>
      );
    }
    if (selected === "upload") {
      return (
        <div className="pd-work">
          <div className="pd-dropzone">
            <input
              type="file"
              id="upload-file"
              className="pd-file"
              onChange={(e) => {
                /* hook to backend later */
              }}
            />
            <label htmlFor="upload-file">
              <strong>Drop file here</strong> or{" "}
              <span className="link">browse</span>
              <div className="pd-sub">Supported: mp4, mp3, wav</div>
            </label>
          </div>
        </div>
      );
    }
    if (selected === "recap") {
      return (
        <div className="pd-work">
          <div className="pd-chat">
            <div className="pd-chat-body">
              {messages.map((m, i) => (
                <div key={i} className={`pd-msg ${m.role}`}>
                  {m.text}
                </div>
              ))}
            </div>
            <form className="pd-chat-input" onSubmit={sendChat}>
              <button
                type="button"
                className="button pd-voice-btn"
                title="Toggle voice"
              >
                🔊
              </button>
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Type a message…"
              />
              <button className="button" type="submit">
                Send
              </button>
            </form>
          </div>
        </div>
      );
    }
    if (selected === "voice") {
      return (
        <div className="pd-work">
        <div className="pd-row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button className="button" onClick={handleConnectWs}>
            1) Connect
          </button>
          <button
              className="button"
              onClick={vStatus === "mic" ? handleStopMicWs : handleStartMicWs}
              disabled={vStatus === "idle"}
          >
            {vStatus === "mic" ? "Stop Mic" : "Start Mic"}
          </button>
          <button className="button" onClick={handleStopAndAsk} disabled={vStatus !== "mic"}>
            Stop & Ask
          </button>
          <button className="button" onClick={handleSendTextWs} disabled={vStatus === "idle"}>
            Send Text
          </button>
          <button className="button" onClick={handleHangupWs} disabled={vStatus === "idle"}>
            Hang Up
          </button>
          <button
            className="button"
            onClick={() => {
              if (!sessionId) return;
              const url = `/soap-note/${pid}?session_id=${encodeURIComponent(sessionId)}`;
              window.open(url, "_blank", "noopener,noreferrer");
            }}
            disabled={!sessionId}
          >
            Open SOAP Page
          </button>
        </div>

          <div className="pd-sub" style={{ marginTop: 12 }}>
            Status: <strong>{vStatus}</strong>
            {sessionId ? <> • Session: <code>{sessionId.slice(0,8)}…</code></> : null}
          </div>

          <div className="pd-card" style={{ marginTop: 12 }}>
            <h3 className="pd-card-title">Live Notes (doctor-supervised)</h3>

            {!editingNotes ? (
              <>
                <pre style={{ whiteSpace: "pre-line", minHeight: 120, background: "#fafafa", padding: 8, borderRadius: 6 }}>
                  {liveNotes || "— (no notes yet) —"}
                </pre>
                <div className="pd-row" style={{ gap: 8 }}>
                  <button className="button" onClick={() => { setEditingNotes(true); setNotesDraft(liveNotes); }} disabled={!sessionId}>
                    Edit
                  </button>
                  <button className="button" onClick={() => alert("Approve & Save: stub; will call tool in next step.")} disabled={!sessionId}>
                    Approve & Save
                  </button>
                  <button className="button" onClick={handleAskAgentToRevise} disabled={vStatus === "idle" || !latestToolCallId}>
                    Ask agent to revise
                  </button>
                </div>
              </>
            ) : (
              <>
                <textarea
                  className="input"
                  style={{ width: "100%", minHeight: 160 }}
                  value={notesDraft}
                  onChange={(e) => setNotesDraft(e.target.value)}
                />
                <div className="pd-row" style={{ gap: 8 }}>
                  <button className="button" onClick={saveEditedNotes} disabled={!sessionId}>
                    Save Notes
                  </button>
                  <button className="button" onClick={() => { setEditingNotes(false); setNotesDraft(liveNotes); }}>
                    Cancel
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Optional: show SOAP preview if backend echoes it */}
          {soapPreview && (
            <div className="pd-card" style={{ marginTop: 12 }}>
              <h3 className="pd-card-title">SOAP Preview (from tool)</h3>
              <pre style={{ whiteSpace: "pre-wrap" }}>
{JSON.stringify(soapPreview, null, 2)}
              </pre>
            </div>
          )}

          {lastEvent && (
            <pre style={{ marginTop: 12, maxHeight: 160, overflow: "auto" }}>
{JSON.stringify(lastEvent, null, 2)}
            </pre>
          )}
        </div>
      );
    }

    if (selected === "call") {
      return (
        <div className="pd-work">
          <div className="pd-field">
            <label>Platform</label>
            <select className="input" defaultValue="zoom">
              <option value="zoom">Zoom</option>
              <option value="meet">Google Meet</option>
              <option value="phone">Phone</option>
            </select>
          </div>
          <button
            className="button"
            onClick={() => alert("Mock: launching call…")}
          >
            Start Call
          </button>
          <div className="pd-sub" style={{ marginTop: 8 }}>
            This launches inside this panel; patient details remain on the left.
          </div>
        </div>
      );
    }
    return null;
  };

  return (
    <main className="pd-main">
      <div className="container pd-grid">
        {/* LEFT */}
        <section className="pd-left">{left}</section>

        {/* RIGHT: full-height panel with single-select options + workspace */}
        <aside className="pd-right">
          <div className="pd-panel">
            <div className="pd-panel-scroll">
              <div className="pd-options">
                {OPTS.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    className={`pd-opt ${selected === o.id ? "selected" : ""}`}
                    onClick={() => {
                      setSelected(o.id); /* single-select */
                    }}
                    aria-pressed={selected === o.id}
                  >
                    <div className="pd-opt-icon">{o.icon}</div>
                    <div className="pd-opt-body">
                      <strong>{o.title}</strong>
                      <div className="pd-sub">{o.sub}</div>
                    </div>
                  </button>
                ))}
              </div>

              <button
                className={`button pd-cta ${!selected ? "disabled" : ""}`}
                disabled={!selected}
                onClick={() => setStarted(true)}
              >
                Start
              </button>

              <div className="pd-divider" />

              {/* Workspace area swaps based on selected option after Start */}
              {renderWorkspace()}
            </div>
          </div>
        </aside>
      </div>
    </main>
  );
}
