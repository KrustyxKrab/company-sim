import { World } from "./scene/World";
import { Caption, CommandBar, Side, TopBar } from "./ui/Panels";

export function App() {
  return (
    <div className="app">
      <div className="stage">
        <World />
        <Caption />
        <div className="legend">
          <span><i className="dot dim" /> asleep</span>
          <span><i className="dot ring" /> glancing</span>
          <span><i className="dot lit" /> acting</span>
          <span><i className="dot orange" /> your input</span>
          <span>terrace height = workload · light = mood</span>
        </div>
      </div>
      <TopBar />
      <aside className="side">
        <Side />
      </aside>
      <CommandBar />
    </div>
  );
}
