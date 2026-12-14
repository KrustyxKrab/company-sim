// The isometric diorama. State is landscape, not dashboards:
//   terrace height = workload, terrace light = team mood, tremble = stress,
//   pawn dim/pulse/lit = asleep/glancing/acting, parcels = messages,
//   paths thicken with traffic, orange = anything caused by your input.

import { Html, Line, OrbitControls, OrthographicCamera } from "@react-three/drei";
import { Canvas, useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";
import { EXTERNAL, getState, setState, useStore, type Parcel } from "../store";
import { buildLayout, ORANGE, TEAM_COLORS, type Layout } from "./layout";

const COOL = new THREE.Color("#5c7894");
const WARM = new THREE.Color("#d9b071");
const lerpColor = (a: THREE.Color, b: THREE.Color, t: number) => a.clone().lerp(b, Math.min(1, Math.max(0, t)));

function teamStats(teamMembers: string[]) {
  const people = getState().people;
  const xs = teamMembers.map((id) => people[id]).filter(Boolean);
  if (!xs.length) return { mood: 0.5, load: 0, stress: 0.3 };
  const avg = (f: (p: (typeof xs)[number]) => number) => xs.reduce((a, p) => a + f(p!), 0) / xs.length;
  return { mood: avg((p) => p.mood), load: avg((p) => p.wakesToday / Math.max(1, p.budget)), stress: avg((p) => p.stress) };
}

function Terrace({ id, layout, color }: { id: string; layout: Layout; color: string }) {
  const t = layout.terraces[id]!;
  const top = useRef<THREE.Mesh>(null);
  const body = useRef<THREE.Group>(null);
  const topMat = useRef<THREE.MeshStandardMaterial>(null);
  useFrame(({ clock }) => {
    const s = teamStats(t.members);
    const h = 0.35 + Math.min(1.4, s.load * 1.6);
    if (body.current) {
      body.current.scale.y += (h - body.current.scale.y) * 0.06;
      const tremble = s.stress > 0.62 ? Math.sin(clock.elapsedTime * 38) * 0.015 * (s.stress - 0.6) * 10 : 0;
      body.current.position.x = t.x + tremble;
    }
    if (topMat.current) topMat.current.color.copy(lerpColor(COOL, WARM, (s.mood - 0.3) / 0.5));
    if (top.current && body.current) top.current.position.y = body.current.scale.y + 0.01;
  });
  return (
    <group>
      <group ref={body} position={[t.x, 0, t.z]} scale={[1, 0.35, 1]}>
        <mesh position={[0, 0.5, 0]} castShadow receiveShadow>
          <boxGeometry args={[t.w, 1, t.d]} />
          <meshStandardMaterial color={color} roughness={0.9} />
        </mesh>
      </group>
      <mesh ref={top} position={[t.x, 0.36, t.z]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[t.w - 0.12, t.d - 0.12]} />
        <meshStandardMaterial ref={topMat} color="#8aa0b4" roughness={0.8} />
      </mesh>
      <Html position={[t.x, 0, t.z + t.d / 2 + 0.25]} center distanceFactor={undefined} zIndexRange={[5, 0]}>
        <div className="terrace-label">{t.team.name}</div>
      </Html>
    </group>
  );
}

function Pawn({ id, layout, color }: { id: string; layout: Layout; color: string }) {
  const seat = layout.seats[id]!;
  const group = useRef<THREE.Group>(null);
  const mat = useRef<THREE.MeshStandardMaterial>(null);
  const ring = useRef<THREE.Mesh>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const selected = useStore((s) => s.selected === id);
  const name = useStore((s) => s.hello?.people.find((p) => p.id === id)?.name ?? id);
  const base = useMemo(() => new THREE.Color(color), [color]);

  useFrame(({ clock }) => {
    const s = getState();
    const now = performance.now();
    const act = s.activity[id];
    const live = s.people[id];
    const terraceH = layout.terraces[seat.team] ? 0.35 + Math.min(1.4, teamStats(layout.terraces[seat.team]!.members).load * 1.6) : 0.35;
    const acting = act && act.until > now && act.kind === "act";
    const glancing = act && act.until > now && act.kind === "glance";
    if (group.current) {
      const y = group.current.position.y;
      const target = terraceH + (acting ? 0.12 + Math.sin(clock.elapsedTime * 6) * 0.04 : 0);
      group.current.position.y = y + (target - y) * 0.15;
    }
    if (mat.current) {
      const away = !!live?.absent;
      mat.current.color.copy(away ? new THREE.Color("#55595f") : base);
      mat.current.emissive.copy(acting ? new THREE.Color("#ffe2b8") : new THREE.Color("#000000"));
      mat.current.emissiveIntensity = acting ? 0.55 : 0;
      mat.current.opacity = acting || glancing || selected ? 1 : away ? 0.35 : 0.55;
    }
    if (ring.current) {
      const m = ring.current.material as THREE.MeshBasicMaterial;
      if (glancing) {
        const k = 1 - (act!.until - now) / 1400;
        ring.current.scale.setScalar(0.6 + k * 1.2);
        m.opacity = 0.7 * (1 - k);
      } else m.opacity = selected ? 0.5 : 0;
      if (selected && !glancing) ring.current.scale.setScalar(1.1);
    }
    if (bubble.current) {
      bubble.current.style.opacity = acting ? "1" : "0";
      if (acting && act?.text) bubble.current.textContent = act.text.length > 90 ? `${act.text.slice(0, 89)}…` : act.text;
      else if (acting) bubble.current.textContent = "…";
    }
  });

  return (
    <group ref={group} position={[seat.x, 0.35, seat.z]}>
      <mesh
        position={[0, 0.45, 0]}
        castShadow
        onClick={(e) => {
          e.stopPropagation();
          setState({ selected: id, focusEvent: null });
        }}
        onPointerOver={() => (document.body.style.cursor = "pointer")}
        onPointerOut={() => (document.body.style.cursor = "")}
      >
        <capsuleGeometry args={[0.27, 0.5, 4, 14]} />
        <meshStandardMaterial ref={mat} color={color} transparent roughness={0.6} />
      </mesh>
      <mesh ref={ring} position={[0, 0.02, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.4, 0.5, 32]} />
        <meshBasicMaterial color={selected ? "#ffffff" : "#e8edf2"} transparent opacity={0} />
      </mesh>
      <Html position={[0, 1.35, 0]} center zIndexRange={[10, 0]}>
        <div ref={bubble} className="bubble" style={{ opacity: 0 }} />
      </Html>
      {selected && (
        <Html position={[0, -0.05, 0.55]} center zIndexRange={[10, 0]}>
          <div className="pawn-name">{name}</div>
        </Html>
      )}
    </group>
  );
}

function seatPos(layout: Layout, id: string): THREE.Vector3 {
  if (id === EXTERNAL) return new THREE.Vector3(layout.gate.x, 0.5, layout.gate.z);
  const s = layout.seats[id];
  return s ? new THREE.Vector3(s.x, 1.0, s.z) : new THREE.Vector3(0, 1, 0);
}

function Parcels({ layout }: { layout: Layout }) {
  const parcels = useStore((s) => s.parcels);
  return (
    <>
      {parcels.map((p) => (
        <ParcelMesh key={p.id} p={p} layout={layout} />
      ))}
    </>
  );
}

function ParcelMesh({ p, layout }: { p: Parcel; layout: Layout }) {
  const ref = useRef<THREE.Mesh>(null);
  const a = useMemo(() => seatPos(layout, p.from), [layout, p.from]);
  const b = useMemo(() => seatPos(layout, p.to), [layout, p.to]);
  useFrame(() => {
    if (!ref.current) return;
    const k = Math.min(1, (performance.now() - p.start) / p.duration);
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    ref.current.position.lerpVectors(a, b, e);
    ref.current.position.y += Math.sin(Math.PI * e) * (1.2 + a.distanceTo(b) * 0.12);
    ref.current.rotation.y += 0.08;
    ref.current.visible = k < 1;
  });
  return (
    <mesh
      ref={ref}
      castShadow
      onClick={(ev) => {
        ev.stopPropagation();
        setState({ focusEvent: p.eventId });
      }}
    >
      <boxGeometry args={[0.24, 0.17, 0.24]} />
      <meshStandardMaterial color={p.orange ? ORANGE : "#e9e4d8"} emissive={p.orange ? ORANGE : "#000"} emissiveIntensity={p.orange ? 0.4 : 0} />
    </mesh>
  );
}

function Paths({ layout }: { layout: Layout }) {
  const traffic = useStore((s) => s.traffic);
  const pts = (id: string): [number, number, number] =>
    id === "outside" ? [layout.gate.x, 0.06, layout.gate.z] : [layout.terraces[id]?.x ?? 0, 0.06, layout.terraces[id]?.z ?? 0];
  return (
    <>
      {Object.entries(traffic).map(([k, n]) => {
        const [a, b] = k.split("|") as [string, string];
        return <Line key={k} points={[pts(a), pts(b)]} color="#c9c2b0" lineWidth={Math.min(9, 1 + Math.log2(1 + n) * 2)} transparent opacity={0.55} />;
      })}
    </>
  );
}

/** External events roll in like a weather front across the tile. */
function Fronts({ layout }: { layout: Layout }) {
  const fronts = useStore((s) => s.fronts);
  return (
    <>
      {fronts.map((f) => (
        <FrontMesh key={f.id} start={f.start} layout={layout} />
      ))}
    </>
  );
}

function FrontMesh({ start, layout }: { start: number; layout: Layout }) {
  const ref = useRef<THREE.Mesh>(null);
  useFrame(() => {
    if (!ref.current) return;
    const k = Math.min(1, (performance.now() - start) / 3500);
    ref.current.position.x = -layout.size / 2 + k * layout.size;
    (ref.current.material as THREE.MeshBasicMaterial).opacity = 0.35 * Math.sin(Math.PI * k);
  });
  return (
    <mesh ref={ref} position={[-layout.size / 2, 1.2, 0]} rotation={[0, Math.PI / 2, 0]}>
      <planeGeometry args={[layout.size, 2.6]} />
      <meshBasicMaterial color={ORANGE} transparent opacity={0} side={THREE.DoubleSide} depthWrite={false} />
    </mesh>
  );
}

function Gate({ layout }: { layout: Layout }) {
  return (
    <group position={[layout.gate.x, 0, layout.gate.z]}>
      <mesh position={[0, 0.25, 0]} castShadow>
        <cylinderGeometry args={[0.35, 0.45, 0.5, 6]} />
        <meshStandardMaterial color="#3a4250" roughness={0.9} />
      </mesh>
      <Html position={[0, 0, 0.75]} center zIndexRange={[5, 0]}>
        <div className="terrace-label dim">outside world</div>
      </Html>
    </group>
  );
}

export function World() {
  const hello = useStore((s) => s.hello);
  const layout = useMemo(() => (hello ? buildLayout(hello.teams, hello.people) : null), [hello?.world]);
  if (!hello || !layout) return null;
  const teamColor = (team: string) => TEAM_COLORS[Math.max(0, hello.teams.findIndex((t) => t.id === team)) % TEAM_COLORS.length]!;
  return (
    <Canvas shadows dpr={[1, 2]} onPointerMissed={() => setState({ selected: null, focusEvent: null })} gl={{ antialias: true, preserveDrawingBuffer: true }}>
      <color attach="background" args={["#0f1115"]} />
      <OrthographicCamera makeDefault position={[22, 20, 22]} zoom={Math.min(52, 800 / layout.size)} near={-100} far={200} />
      <OrbitControls enableRotate={true} minPolarAngle={0.6} maxPolarAngle={1.1} enableDamping makeDefault target={[0, 0, 0]} />
      <ambientLight intensity={0.55} />
      <directionalLight
        position={[10, 18, 6]}
        intensity={1.5}
        color="#fff1dc"
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-layout.size}
        shadow-camera-right={layout.size}
        shadow-camera-top={layout.size}
        shadow-camera-bottom={-layout.size}
      />
      <group>
        {/* The floating tile */}
        <mesh position={[0, -0.6, 0]} receiveShadow>
          <boxGeometry args={[layout.size, 1.2, layout.size]} />
          <meshStandardMaterial color="#232832" roughness={0.95} />
        </mesh>
        <mesh position={[0, 0.001, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <planeGeometry args={[layout.size - 0.3, layout.size - 0.3]} />
          <meshStandardMaterial color="#2b313c" roughness={1} />
        </mesh>
        <Paths layout={layout} />
        {Object.keys(layout.terraces).map((id) => (
          <Terrace key={id} id={id} layout={layout} color={teamColor(id)} />
        ))}
        {hello.people.map((p) => (
          <Pawn key={p.id} id={p.id} layout={layout} color={teamColor(p.team)} />
        ))}
        <Gate layout={layout} />
        <Parcels layout={layout} />
        <Fronts layout={layout} />
      </group>
    </Canvas>
  );
}
