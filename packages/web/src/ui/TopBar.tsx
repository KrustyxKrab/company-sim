import { api, COMPANY, dayOf, latestInput, setState, timeOf, useStore } from "../store";

const SPEEDS = [
  { v: 2, label: "Slow" },
  { v: 10, label: "Normal" },
  { v: 60, label: "Fast" },
];

function status(c: { playing: boolean; idle: boolean; stopReason: string | null }, watching: boolean): { text: string; tone: "" | "danger" } {
  if (watching) return c.stopReason ? { text: `Run ended: ${c.stopReason}`, tone: "" } : { text: "Watching", tone: "" };
  if (c.stopReason) return { text: `Stopped: ${c.stopReason.replace(/^budget: /, "budget reached, ")}`, tone: "danger" };
  if (c.playing && c.idle) return { text: "Quiet", tone: "" };
  return { text: c.playing ? "Running" : "Paused", tone: "" };
}

function ThemeIcon({ dark }: { dark: boolean }) {
  return dark ? (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" stroke="currentColor" strokeLinecap="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" fill="none" stroke="currentColor" strokeLinejoin="round" />
    </svg>
  );
}

export function TopBar({ mode, onTheme }: { mode: "light" | "dark"; onTheme: () => void }) {
  const hello = useStore((s) => s.hello);
  const clock = useStore((s) => s.clock);
  const connected = useStore((s) => s.connected);
  const testing = useStore((s) => latestInput(s.events));
  if (!hello || !clock) {
    return (
      <header className="topbar">
        <span className="muted">{connected ? "Loading the company…" : "Connecting to the simulator on this machine…"}</span>
      </header>
    );
  }
  const watching = !!hello.watch;
  const st = status(clock, watching);
  const running = clock.playing && !clock.stopReason;
  return (
    <header className="topbar">
      <div className="title">
        <button className="company link" onClick={() => setState({ selected: COMPANY, focusEvent: null })} title="What the simulation knows about the company">
          {hello.company.name}
        </button>
        <span className="scenario" title={testing ?? undefined}>{watching ? `Watching ${hello.watch!.world}: follows the run as it is written` : testing ? `Testing: ${testing}` : "Runs on its own. Optional: inject a message, email or news to test it"}</span>
      </div>

      <div className="transport" role="group" aria-label="Simulation">
        {!watching && (
          <>
            <button
              className="btn primary play"
              onClick={() => api.control({ playing: !clock.playing })}
              disabled={!!clock.stopReason}
              aria-label={running ? "Pause" : "Play"}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                {running ? <path d="M5 3.5v9M11 3.5v9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /> : <path d="M5 3.2v9.6L12.5 8Z" fill="currentColor" />}
              </svg>
              {running ? "Pause" : "Play"}
            </button>
            <div className="segmented" role="group" aria-label="Speed">
              {SPEEDS.map((s) => (
                <button key={s.v} aria-pressed={clock.speed === s.v} onClick={() => api.control({ speed: s.v })} title={`${s.v} simulated minutes per second`}>
                  {s.label}
                </button>
              ))}
            </div>
            <span className="divider" aria-hidden="true" />
          </>
        )}
        <div className="clock" aria-label="Simulated time">
          <span className="time">{timeOf(clock.now).slice(4)}</span>
          <span>{dayOf(clock.now)}</span>
        </div>
      </div>

      <div className="end">
        <span className={`chip status ${st.tone} ${running ? "live" : ""}`} title={st.text}>
          <i className="dot" aria-hidden="true" />
          {st.text}
        </span>
        <span className="chip" title={hello.offline ? "No API key set: simple rules stand in for the models" : `${clock.calls} model calls`}>
          {hello.offline ? "Offline" : `$${clock.cost_usd.toFixed(3)}`}
        </span>
        <button className="btn icon" onClick={onTheme} aria-label={mode === "dark" ? "Use light theme" : "Use dark theme"}>
          <ThemeIcon dark={mode === "dark"} />
        </button>
      </div>
    </header>
  );
}
