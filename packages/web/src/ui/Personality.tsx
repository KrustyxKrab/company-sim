// Why this person behaves as they do: every personality value next to what it
// is grounded on (interview, test, derived, hand-written, sampled, default),
// where it acts in the simulation, and the exact lines the model reads.

import type { Grounded, GroundingKind, PersonalityCard } from "../types";

const KIND_LABEL: Record<GroundingKind, string> = {
  interview: "interview",
  measured: "test result",
  derived: "derived",
  given: "hand-written",
  sampled: "sampled",
  default: "default",
};

const ORDER: GroundingKind[] = ["interview", "measured", "derived", "given", "sampled", "default"];

function Source({ g }: { g: Pick<Grounded, "kind" | "source" | "confidence" | "evidence"> }) {
  return (
    <span className={`src src-${g.kind}`} title={[g.source, g.evidence ? `"${g.evidence}"` : ""].filter(Boolean).join("\n")}>
      {KIND_LABEL[g.kind]}
      {g.confidence && g.confidence !== "high" ? ` · ${g.confidence}` : ""}
    </span>
  );
}

function Meter({ v }: { v: number }) {
  return (
    <span className="meter-line">
      <span style={{ left: `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%` }} />
    </span>
  );
}

function Rows({ items }: { items: Grounded[] }) {
  return (
    <table className="grounded">
      <tbody>
        {items.map((g) => (
          <tr key={g.key}>
            <td className="name">{g.label}</td>
            <td><Meter v={g.value} /></td>
            <td className="num">{g.value.toFixed(2)}</td>
            <td><Source g={g} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Personality({ card }: { card: PersonalityCard }) {
  const total = ORDER.reduce((a, k) => a + card.counts[k], 0) || 1;
  return (
    <div className="personality">
      <div className="grounding">
        <div className="type">
          {card.type}
          {card.archetype ? <span className="muted"> · {card.archetype}</span> : null}
        </div>
        <div className="small">{card.grounding}</div>
        <div className="mix" title="What the values rest on">
          {ORDER.filter((k) => card.counts[k] > 0).map((k) => (
            <span key={k} className={`seg src-${k}`} style={{ flexGrow: card.counts[k] / total }}>
              {KIND_LABEL[k]} {card.counts[k]}
            </span>
          ))}
        </div>
      </div>

      <div className="subhead">MBTI axes</div>
      <table className="grounded">
        <tbody>
          {card.axes.map((a) => (
            <tr key={a.key}>
              <td className="name">{a.lo}</td>
              <td><Meter v={a.value} /></td>
              <td className="name right">{a.hi}</td>
              <td><Source g={a} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted small">{card.axes.map((a) => a.reads).join(" · ")}</div>

      <div className="subhead">Traits</div>
      <Rows items={card.traits} />

      {card.biases.length > 0 && (
        <>
          <div className="subhead">Biases (fire in matching situations)</div>
          <Rows items={card.biases} />
        </>
      )}

      <div className="subhead">Slips (chance per wake)</div>
      <Rows items={card.slips} />

      {(card.voice.lines.length > 0 || card.private_goal) && <div className="subhead">Voice and private goal</div>}
      {card.voice.lines.length > 0 && (
        <div className="small">
          {card.voice.lines.map((l) => `"${l}"`).join("  ")} <Source g={{ kind: card.voice.kind, source: card.voice.source }} />
        </div>
      )}
      {card.private_goal && (
        <div className="small">
          {card.private_goal.text} <Source g={{ kind: card.private_goal.kind, source: card.private_goal.source }} />
          <div className="muted small">Others never see this; it steers what they push for.</div>
        </div>
      )}

      {card.evidence.length > 0 && (
        <>
          <div className="subhead">Evidence</div>
          {card.evidence.map((e) => (
            <blockquote key={e.field}>
              <span className="muted small">{e.field}</span>
              {"\n"}
              {e.quote}
            </blockquote>
          ))}
        </>
      )}

      <div className="subhead">Where it acts</div>
      <table className="grounded effects">
        <tbody>
          {card.effects.map((e) => (
            <tr key={e.where}>
              <td className="name">{e.where}</td>
              <td className="small">{e.how}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <details className="prompt">
        <summary>What the model reads</summary>
        <pre>{card.prompt}</pre>
      </details>
    </div>
  );
}
