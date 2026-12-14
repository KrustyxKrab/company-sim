import { useEffect, useState } from "react";
import { Stage } from "./scene/Stage";
import { useStore } from "./store";
import { Composer } from "./ui/Composer";
import { Side } from "./ui/Panels";
import { TopBar } from "./ui/TopBar";

type Mode = "light" | "dark";

/** Theme: the pack's scene.theme picks light, dark or the system's; the toggle overrides it for this browser. */
function useTheme(): [Mode, () => void] {
  const theme = useStore((s) => s.hello?.scene.theme);
  const system = (): Mode => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const [own, setOwn] = useState<Mode | null>(() => (localStorage.getItem("theme") as Mode | null) ?? null);
  const mode: Mode = own ?? (theme && theme.mode !== "auto" ? theme.mode : system());
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", mode === "dark");
    root.style.colorScheme = mode;
    // the pack may choose its accent; it still lands in the one token everything reads
    if (theme?.accent) root.style.setProperty("--color-accent", theme.accent);
  }, [mode, theme?.accent]);
  return [
    mode,
    () => {
      const next = mode === "dark" ? "light" : "dark";
      localStorage.setItem("theme", next);
      setOwn(next);
    },
  ];
}

export function App() {
  const [mode, toggle] = useTheme();
  return (
    <div className="app">
      <TopBar mode={mode} onTheme={toggle} />
      <main className="main">
        <section className="stage" aria-label="The company">
          <Stage />
          <Composer />
        </section>
        <aside className="side">
          <Side />
        </aside>
      </main>
    </div>
  );
}
