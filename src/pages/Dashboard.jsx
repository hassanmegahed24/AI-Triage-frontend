// src/pages/Dashboard.jsx
import { useEffect, useMemo, useState } from "react";
import axios from "axios";

const toYmdLocal = (d) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};
const parseYmdLocal = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const fmtLongLocal = (ymd) =>
  parseYmdLocal(ymd).toLocaleDateString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

const API_BASE = process.env.REACT_APP_API_BASE || "http://127.0.0.1:8000";

export default function Dashboard() {
  const [ymd, setYmd] = useState(toYmdLocal(new Date()));
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const dayString = useMemo(() => fmtLongLocal(ymd), [ymd]);

  const fetchDay = async () => {
    try {
      setLoading(true);
      setErr("");
      const { data } = await axios.get(
        `${API_BASE.replace(/\/$/, "")}/db/patient_feedback`,
        { params: { ymd, limit: 10 } }
      );
      const items = Array.isArray(data) ? data : data?.data ?? [];
      setRows(items);
    } catch (e) {
      console.error(e);
      setErr("Could not load live data from AWS.");
      setRows([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ymd]);

  const onDateChange = (e) => setYmd(e.target.value);

  const mockRow = {
    id: "mock-a1",
    patient_id: "a1",
    patient_name: "Sarah Johnson",
    age: "45",
    sex: "F",
    datetime: "",
    feedback: "Persistent headaches improving with conservative management.",
    treatment: "Voice follow-up",
  };

  const effectiveRows = rows.length ? rows : [mockRow];

  const cards = effectiveRows.map((r) => {
    const rawDate = r.datetime || r.created_at || r.timestamp || "";
    const d = new Date(String(rawDate).replace(" ", "T"));
    const hh = d.getHours();
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ampm = hh >= 12 ? "PM" : "AM";
    const hh12 = ((hh + 11) % 12) + 1;

    return {
      id: r.id,
      patientId: r.patient_id,
      name: r.patient_name || `Patient #${r.patient_id ?? "—"}`,
      age: r.age ?? "—",
      sex: r.sex ?? "—",
      dateLabel: rawDate ? d.toLocaleDateString() : "",
      time: isNaN(d) ? "—" : `${hh12}:${mm} ${ampm}`,
      note:
        r.feedback ||
        `${r.feedback_type ? `[${r.feedback_type}] ` : ""}${r.treatment ?? "Visit"}`,
    };
  });

  return (
    <main className="dash-main">
      <div className="container">
        <h1 className="dash-hello">
          Hello, <span className="dash-name">Dr. Jane</span>
        </h1>

        <div className="dash-header">
          <div className="date-display">{dayString}</div>
          <div className="date-control">
            <label htmlFor="date" className="sr-only">
              Choose date
            </label>
            <input
              id="date"
              className="date-input"
              type="date"
              value={ymd}
              onChange={onDateChange}
            />
            <button className="btn" style={{ marginLeft: 12 }} onClick={fetchDay}>
              Refresh
            </button>
          </div>
        </div>

        <h2 className="dash-title">Patient Dashboard</h2>

        {loading && <div className="loading">Loading…</div>}
        {err && <div className="warning">{err}</div>}

        <div className="cards">
          {cards.map((p, i) => (
            <article key={p.id ?? i} className="card">
              <h3 className="card-name">{p.name}</h3>
              <div className="card-meta">
                {p.age}, {p.sex}
              </div>
              <div className="card-time">{p.time}</div>
              {p.dateLabel && <div className="card-date">{p.dateLabel}</div>}
              <hr className="card-rule" />
              <div className="card-label">Primary Complaint</div>
              <p className="card-note">{p.note}</p>

              <a
                href={p.patientId ? `/patient/${p.patientId}` : "#select"}
                className="card-link"
              >
                Select &gt;
              </a>
            </article>
          ))}
        </div>
      </div>
    </main>
  );
}
