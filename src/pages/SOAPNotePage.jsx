import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import jsPDF from "jspdf";

const emptyData = {
  subjective: "",
  objective: "",
  assessment: "",
  doctorsNote: "",
};

export default function SOAPNotePage() {
  const { pid } = useParams();
  const navigate = useNavigate();
  const API_BASE =
    process.env.REACT_APP_API_BASE ||
    `${window.location.protocol}//${window.location.hostname}:8000`;

  const [isLoading, setIsLoading] = useState(true);
  const [isEditing, setIsEditing] = useState(false);
  const [originalData, setOriginalData] = useState(emptyData);
  const [soapData, setSoapData] = useState(emptyData);
  const [patientInfo, setPatientInfo] = useState(null);
  const [sessionId, setSessionId] = useState(null);
  const [generatedAt, setGeneratedAt] = useState(null);

  const patientFallback = useMemo(
    () => ({
      name: "Patient",
      id: pid?.toUpperCase() || "",
      dob: "Unknown",
      visitType: "Voice Session",
    }),
    [pid]
  );

  const resolvedPatient = patientInfo || patientFallback;

  const applySoapPayload = useCallback((payload) => {
    if (!payload) return;
    const { soap, observation, patient, timestamp } = payload;
    const subjective = soap?.subjective || "";
    const objective = soap?.objective || "";
    const assessmentRaw = soap?.assessment || "";
    const assessment = Array.isArray(assessmentRaw)
      ? assessmentRaw.join("\n")
      : assessmentRaw || "";
    const doctorNote = observation || "";

    const hydrated = {
      subjective,
      objective,
      assessment,
      doctorsNote: doctorNote,
    };
    setSoapData(hydrated);
    setOriginalData(hydrated);
    const info = patient || patientFallback;
    setPatientInfo((prev) => info || prev || patientFallback);
    if (timestamp) setGeneratedAt(timestamp);
  }, [patientFallback]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sessionIdFromQuery = params.get("session_id") || window.sessionStorage.getItem("lastSoapSessionId");
    setSessionId(sessionIdFromQuery);
  }, [pid]);

  useEffect(() => {
    const load = async () => {
      if (!sessionId) {
        setIsLoading(false);
        return;
      }

      setIsLoading(true);

      // 1) Seed from sessionStorage if present for faster render
      try {
        const cached = window.sessionStorage.getItem(`soapPreview:${sessionId}`);
        if (cached) {
          const parsed = JSON.parse(cached);
          applySoapPayload(parsed);
          setIsLoading(false);
        }
      } catch (err) {
        console.warn("Failed to parse cached SOAP preview", err);
      }

      // 2) Always attempt to fetch the latest snapshot from the backend
      try {
        const url = `${API_BASE.replace(/\/$/, "")}/realtime/live-notes?session_id=${encodeURIComponent(sessionId)}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`GET live-notes ${res.status}`);
        const j = await res.json();
        const payload = {
          sessionId,
          soap: j?.soap || {},
          observation: j?.notes || j?.observation || "",
          timestamp: Date.now(),
        };
        applySoapPayload(payload);
      } catch (err) {
        console.warn("Failed to refresh SOAP preview", err);
      } finally {
        setIsLoading(false);
      }
    };

    load();
  }, [API_BASE, sessionId, applySoapPayload]);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setSoapData((prev) => ({ ...prev, [name]: value }));
  };

  const handleDuplicateAssessment = () => {
    setSoapData((prev) => ({
      ...prev,
      doctorsNote: prev.assessment,
    }));
  };

  const handleCancel = () => {
    setSoapData(originalData);
    setIsEditing(false);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!sessionId) {
      alert("Missing session. Unable to save.");
      return;
    }

    try {
      const res = await fetch(`${API_BASE.replace(/\/$/, "")}/summary/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, approve_save: true }),
      });
      if (!res.ok) throw new Error(`Finalize save failed: ${res.status}`);
      alert("SOAP note saved to EHR stub.");
      setOriginalData(soapData);
      const timestamp = Date.now();
      setGeneratedAt(timestamp);
      if (typeof window !== "undefined") {
        try {
          window.sessionStorage.setItem(
            `soapPreview:${sessionId}`,
            JSON.stringify({
              sessionId,
              soap: {
                subjective: soapData.subjective,
                objective: soapData.objective,
                assessment: soapData.assessment,
              },
              observation: soapData.doctorsNote,
              patient: patientInfo,
              timestamp,
            })
          );
        } catch (err) {
          console.warn("Failed to update cached SOAP preview", err);
        }
      }
      setIsEditing(false);
    } catch (err) {
      console.error(err);
      alert("Failed to save SOAP note.");
    }
  };

  const handleReRecord = () => {
    navigate(`/patient/${pid || "a1"}`);
  };

  // --- 2. THIS IS THE NEW PDF FUNCTION ---
  const handleDownloadPDF = () => {
    const doc = new jsPDF();
    const margin = 20;
    let yPos = margin; // Vertical position tracker
    const pageW = doc.internal.pageSize.getWidth();
    const textW = pageW - margin * 2; // Usable text width

    // --- Helper function to add sections ---
    const addSection = (title, text) => {
      if (yPos > 250) {
        // Check if new page is needed
        doc.addPage();
        yPos = margin;
      }
      doc.setFontSize(16);
      doc.setTextColor(0); // Black
      doc.text(title, margin, yPos);
      yPos += 10;

      doc.setFontSize(11);
      doc.setTextColor(50); // Dark grey
      const textLines = doc.splitTextToSize(text || "N/A", textW);
      doc.text(textLines, margin, yPos);
      yPos += textLines.length * 5 + 10; // Adjust yPos based on text height
    };

    // --- 1. Title ---
    doc.setFontSize(22);
    doc.text("AI-Generated SOAP Note", margin, yPos);
    yPos += 10;
    doc.setFontSize(12);
    doc.setTextColor(100); // Light grey
    const subtitleParts = [];
    if (generatedAt) subtitleParts.push(new Date(generatedAt).toLocaleString());
    if (resolvedPatient.visitType) subtitleParts.push(resolvedPatient.visitType);
    const subtitleText = subtitleParts.length
      ? subtitleParts.join(" • ")
      : "Voice Documentation Session";
    doc.text(subtitleText, margin, yPos);
    yPos += 15;

    // --- 2. Patient Info ---
    doc.setFontSize(16);
    doc.setTextColor(0);
    doc.text("Patient Information", margin, yPos);
    yPos += 8;
    doc.setFontSize(11);
    doc.text(`Name: ${resolvedPatient.name}`, margin, yPos);
    if (resolvedPatient.id) {
      doc.text(`Patient ID: ${resolvedPatient.id}`, margin + 80, yPos);
    }
    yPos += 7;
    if (resolvedPatient.dob) {
      doc.text(`DOB: ${resolvedPatient.dob}`, margin, yPos);
    }
    if (resolvedPatient.visitType) {
      doc.text(`Visit Type: ${resolvedPatient.visitType}`, margin + 80, yPos);
    }
    yPos += 15;

    // --- 3. SOAP Sections ---
    addSection("Subjective", soapData.subjective);
    addSection("Objective", soapData.objective);
    addSection("Assessment", soapData.assessment);
    addSection("Doctor's Note", soapData.doctorsNote);

    // --- 4. Save File ---
    doc.save(`SOAP_Note_${resolvedPatient.name.replace(/\s+/g, "_")}.pdf`);
  };
  // --- END OF NEW FUNCTION ---

  const sections = [
    { key: "subjective", label: "Subjective" },
    { key: "objective", label: "Objective" },
    { key: "assessment", label: "Assessment" },
    { key: "doctorsNote", label: "Doctor's Note (Observation)" },
  ];

  if (isLoading) {
    return (
      <main className="soap-main">
        <div className="container soap-container">
          <div className="soap-card soap-loading">
            Loading AI-Generated Note...
          </div>
        </div>
      </main>
    );
  }

  return (
    <>
      <main className="soap-main">
        <div className="container soap-container">
          <div className="soap-card">
            {/* Header */}
            <div className="soap-header">
              <div>
                <h1 className="soap-title">AI-Generated SOAP Note</h1>
                <p className="soap-meta">
                  {resolvedPatient.visitType || "Voice Documentation Session"}
                  {generatedAt
                    ? ` • ${new Date(generatedAt).toLocaleString()}`
                    : ""}
                </p>
              </div>
              {!isEditing && (
                <div className="soap-header-actions">
                  <button
                    className="button soap-header-btn re-record"
                    onClick={handleReRecord}
                  >
                    Re-record
                  </button>
                  <button
                    className="button soap-header-btn download"
                    onClick={handleDownloadPDF} // <-- Uses the new function
                  >
                    Download PDF
                  </button>
                  <button
                    className="button soap-header-btn edit"
                    onClick={() => setIsEditing(true)}
                  >
                    Edit
                  </button>
                </div>
              )}
            </div>

            {/* Disclaimer */}
            <p className="soap-disclaimer">
              This SOAP note was automatically generated from your voice
              recording using AI. Please review all sections carefully and make
              any necessary edits before saving to the patient record.
            </p>

            {/* Info Grid */}
            <div className="soap-info-grid">
              <div>
                <h2 className="soap-section-title">Patient Information</h2>
                <div className="soap-patient-box">
                  <div className="soap-patient-item">
                    <label>Patient Name</label>
                    <span>{resolvedPatient.name}</span>
                  </div>
                  <div className="soap-patient-item">
                    <label>Patient ID</label>
                    <span>{resolvedPatient.id}</span>
                  </div>
                  <div className="soap-patient-item">
                    <label>Date of Birth</label>
                    <span>{resolvedPatient.dob}</span>
                  </div>
                  <div className="soap-patient-item">
                    <label>Visit Type</label>
                    <span>{resolvedPatient.visitType}</span>
                  </div>
                </div>
              </div>
              <div>
                <h2 className="soap-section-title">Recording Details</h2>
                <div className="soap-details-box">
                  <div className="soap-details-item">
                    <label>Duration</label>
                    <span>3:42</span>
                  </div>
                  <div className="soap-details-item">
                    <label>Word Count</label>
                    <span>287 words</span>
                  </div>
                  <div className="soap-details-item">
                    <label>Processing Time</label>
                    <span>2.1 seconds</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Form */}
            <div className="soap-form">
              {sections.map(({ key, label }) => (
                <div key={key} className="soap-section">
                  <div className="soap-section-header">
                    <label htmlFor={key} className="soap-section-title">
                      {label}
                    </label>
                    {isEditing && key === "assessment" && (
                      <button
                        type="button"
                        className="button soap-duplicate-btn"
                        onClick={handleDuplicateAssessment}
                      >
                        Duplicate to Doctor's Note
                      </button>
                    )}
                  </div>
                  <textarea
                    id={key}
                    name={key}
                    className="soap-textarea"
                    value={soapData[key]}
                    onChange={handleChange}
                    readOnly={!isEditing}
                    rows={8}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      </main>

      {/* Sticky Footer */}
      {isEditing && (
        <footer className="soap-footer">
          <div className="container soap-footer-inner">
            <button
              className="button soap-footer-btn cancel"
              onClick={handleCancel}
            >
              Cancel
            </button>
            <button
              className="button soap-footer-btn save"
              onClick={handleSave}
            >
              Save to Patient Record
            </button>
          </div>
        </footer>
      )}
    </>
  );
}
