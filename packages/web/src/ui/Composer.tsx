// One place to act on the company: message a person, send an email from
// outside, or publish news. Picking a person in the scene fills "To".

import { useEffect, useRef, useState } from "react";
import { api, firstName, setState, useStore, type ComposeMode } from "../store";

const MODES: Array<{ id: ComposeMode; label: string; hint: string }> = [
  { id: "message", label: "Message", hint: "Chat with one person as yourself" },
  { id: "email", label: "Email from outside", hint: "An email from someone outside the company" },
  { id: "news", label: "News", hint: "Something everyone could read; relevance decides who reacts" },
];

export function Composer() {
  const hello = useStore((s) => s.hello);
  const { mode, to } = useStore((s) => s.composer);
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const people = hello?.people ?? [];

  useEffect(() => {
    if (to.length) bodyRef.current?.focus();
  }, [to.join(","), mode]);

  if (!hello) return null;
  if (hello.watch) {
    return (
      <div className="composer watching" role="status">
        <span className="muted small">Watching {hello.watch.world}. This page only follows the run; inputs go in through whatever drives it.</span>
      </div>
    );
  }
  const set = (patch: Partial<{ mode: ComposeMode; to: string[] }>) => setState({ composer: { mode, to, ...patch } });
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? id;

  const ready = body.trim() && (mode === "news" || to.length > 0) && (mode !== "email" || subject.trim());
  const send = async () => {
    if (!ready || sending) return;
    setSending(true);
    setNote(null);
    try {
      if (mode === "message") {
        await api.chat(to[0]!, body.trim());
        setState({ selected: to[0]!, focusEvent: null });
        setNote({ ok: true, text: `Sent to ${name(to[0]!)}. Their answer appears in their panel.` });
      } else if (mode === "email") {
        await api.inject({ kind: "email", channel: "email", to, from: from.trim() || "Someone outside", title: subject.trim(), body: body.trim() });
        setNote({ ok: true, text: `Delivered to ${to.map(name).join(", ")}.` });
      } else {
        await api.inject({ kind: "news", channel: "press", from: "News", title: subject.trim() || body.trim().slice(0, 80), body: body.trim() });
        setNote({ ok: true, text: "Published. Watch who notices it." });
      }
      setBody("");
      setSubject("");
      setState({ started: true });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setSending(false);
    }
  };

  const mac = navigator.platform.toLowerCase().includes("mac");
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="head">
        <div className="segmented" role="tablist" aria-label="What to send">
          {MODES.map((m) => (
            <button type="button" key={m.id} role="tab" aria-selected={mode === m.id} title={m.hint} onClick={() => set({ mode: m.id, to: to.slice(0, 1) })}>
              {m.label}
            </button>
          ))}
        </div>
        {mode !== "news" && (
          <label className="to-chip">
            <span className="muted">To</span>
            <select aria-label="To" value={to[0] ?? ""} onChange={(e) => set({ to: e.target.value ? [e.target.value] : [] })}>
              <option value="">pick someone in the world…</option>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}, {p.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="body">
      {mode !== "message" && (
        <div className="line">
          {mode === "email" && <input aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} placeholder="From (name, company)" />}
          <input
            aria-label={mode === "news" ? "Headline" : "Subject"}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder={mode === "news" ? "Headline" : "Subject"}
          />
        </div>
      )}

      <textarea
        aria-label={mode === "message" ? "Message" : "Text"}
        ref={bodyRef}
        value={body}
        rows={2}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={mode === "message" ? (to[0] ? `Ask ${firstName(name(to[0]))} something…` : "Click a person in the world to talk to them") : "What it says…"}
      />
      </div>

      <div className="foot">
        <span className="hints">
          {note ? <span className={`note ${note.ok ? "" : "danger"}`}>{note.text}</span> : <><span className="kbd">click</span> a person to pick them <span>·</span> <span className="kbd">⇧ ↵</span> new line</>}
        </span>
        {sending && <span className="spin" aria-label="Sending" />}
        <button className="btn send" type="submit" disabled={!ready || sending}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4 20-7z" /></svg>
          Send
          <span className="kbd">{mac ? "⌘" : "Ctrl"}</span>
          <span className="kbd">↵</span>
        </button>
      </div>
    </form>
  );
}
