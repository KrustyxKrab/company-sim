// Every field of a company or a person, as the pack holds it, next to where
// it comes from. The sections and fields arrive from the server
// (describeCompany / describePerson); nothing here knows which fields exist.

import { useState } from "react";
import { personName, useStore } from "../store";
import type { FieldSourceKind, FieldView, SectionView } from "../types";

const KIND_LABEL: Record<FieldSourceKind, string> = {
  evidence: "sourced",
  prior: "estimate",
  hand_written: "typed in",
  default: "default",
  placeholder: "missing",
};
const KINDS: FieldSourceKind[] = ["evidence", "prior", "hand_written", "default", "placeholder"];

const money = (n: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "EUR", maximumFractionDigits: 0, notation: n >= 1e6 ? "compact" : "standard" }).format(n);
const hhmm = (h: number) => `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.round((h % 1) * 60)).padStart(2, "0")}`;

function Value({ f }: { f: FieldView }) {
  const hello = useStore((s) => s.hello);
  const v = f.value;
  if (v === null || v === undefined || v === "") return <span className="muted">none</span>;
  switch (f.display) {
    case "list":
      if (Array.isArray(v) && v.length > 3 && v.every((x) => String(x).length <= 24)) return <span>{v.map(String).join(", ")}</span>;
      return Array.isArray(v) && v.length ? (
        <ul className="plain">
          {v.map((x, i) => (
            <li key={i}>{String(x)}</li>
          ))}
        </ul>
      ) : (
        <span className="muted">none</span>
      );
    case "money":
      return <span className="num">{money(Number(v))}</span>;
    case "share":
      return <span className="num">{Math.round(Number(v) * 1000) / 10}%</span>;
    case "number":
      return <span className="num">{typeof v === "number" ? v.toLocaleString() : String(v)}</span>;
    case "hours": {
      const h = v as { start: number; end: number };
      return <span className="num">{`${hhmm(h.start)} to ${hhmm(h.end)}`}</span>;
    }
    case "person":
      return <span>{personName(String(v))}</span>;
    case "team":
      return <span>{hello?.teams.find((t) => t.id === v)?.name ?? String(v)}</span>;
    case "weight": {
      const w = Number(v);
      return <span className="num">{w > 0.3 ? "close" : w < -0.3 ? "tense" : "neutral"} ({w.toFixed(2)})</span>;
    }
    default:
      if (typeof v === "object") {
        const o = v as { lead?: string | null; parent?: string | null };
        if ("lead" in o) return <span>{[o.lead ? `led by ${personName(o.lead)}` : "no lead", o.parent ? `under ${hello?.teams.find((t) => t.id === o.parent)?.name ?? o.parent}` : ""].filter(Boolean).join(", ")}</span>;
        return <span>{JSON.stringify(v)}</span>;
      }
      return <span>{String(v)}</span>;
  }
}

function Source({ f, open, onToggle }: { f: FieldView; open: boolean; onToggle: () => void }) {
  const s = f.source;
  return (
    <button className={`src src-${s.kind}`} onClick={onToggle} aria-expanded={open} title="Where this comes from">
      {KIND_LABEL[s.kind]}
      {s.confidence && s.kind !== "placeholder" ? ` · ${s.confidence}` : ""}
      {s.contested?.length ? " · disputed" : ""}
    </button>
  );
}

function Why({ f }: { f: FieldView }) {
  const s = f.source;
  const text: Record<FieldSourceKind, string> = {
    evidence: s.why ?? "",
    prior: `Estimated from the role or industry, not from this company: ${s.why ?? ""}`,
    hand_written: "Typed into the company files by hand, no source recorded.",
    default: "Not set: the simulator's default.",
    placeholder: "Not grounded yet. Collect a source for it (ingest_status lists what to fetch).",
  };
  return (
    <div className="why small">
      <p>{text[s.kind]}</p>
      {s.evidence?.length ? (
        <ul className="plain">
          {s.evidence.map((e, i) => (
            <li key={i}>
              {e.uri && /^https?:/.test(e.uri) ? (
                <a href={e.uri} target="_blank" rel="noreferrer">
                  {e.title}
                </a>
              ) : (
                e.title
              )}{" "}
              <span className="muted">({e.kind.replace(/_/g, " ")})</span>
            </li>
          ))}
        </ul>
      ) : null}
      {s.contested?.length ? <p className="muted">Other sources say: {s.contested.map((c) => (Array.isArray(c) ? c.join(", ") : String(c))).join("; ")}</p> : null}
    </div>
  );
}

export function Profile({ sections }: { sections: SectionView[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<FieldSourceKind, number>;
  let total = 0;
  for (const s of sections) for (const f of s.fields) {
    counts[f.source.kind]++;
    total++;
  }
  return (
    <div className="profile">
      <div className="mix" aria-hidden="true">
        {KINDS.filter((k) => counts[k] > 0).map((k) => (
          <span key={k} className={`seg fsrc-${k}`} style={{ flexGrow: counts[k] / (total || 1) }} />
        ))}
      </div>
      <div className="mix-legend small">
        {KINDS.filter((k) => counts[k] > 0).map((k) => (
          <span key={k}>
            {counts[k]} {KIND_LABEL[k]}
          </span>
        ))}
      </div>
      {sections.map((s) => (
        <section key={s.id}>
          <h3>{s.title}</h3>
          <table className="grounded fields">
            <tbody>
              {s.fields.map((f) => (
                <FieldRow key={f.path} f={f} open={open === f.path} onToggle={() => setOpen(open === f.path ? null : f.path)} />
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}

function FieldRow({ f, open, onToggle }: { f: FieldView; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr>
        <td className="name">{f.label}</td>
        <td>
          <Value f={f} />
        </td>
        <td className="right">
          <Source f={f} open={open} onToggle={onToggle} />
        </td>
      </tr>
      {open && (
        <tr className="why-row">
          <td colSpan={3}>
            <Why f={f} />
          </td>
        </tr>
      )}
    </>
  );
}
