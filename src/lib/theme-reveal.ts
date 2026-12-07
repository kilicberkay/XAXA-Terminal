// Wavy theme transition from xaxa-panel (resources/js/core/theme.js): a polygon whose edge is the sum of two sines,
// the radius starts slow, speeds up and eases to a stop. Without View Transitions, with reduced motion
// or with an unknown button, the theme changes instantly.
const WAVE = { duration: 900, depth: 0.075, mainWaves: 6, sideWaves: 3, mainSpin: 7.5, sideSpin: -5, points: 144, frames: 48 };

const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

function waveFrames(x: number, y: number, cover: number): Keyframe[] {
  // In the last frame even the wave trough passes the farthest corner
  const end = cover / (1 - WAVE.depth) + 2;
  const frames: Keyframe[] = [];
  for (let step = 0; step <= WAVE.frames; step++) {
    const t = step / WAVE.frames;
    const radius = end * easeInOutCubic(t);
    const vertices: string[] = [];
    for (let i = 0; i < WAVE.points; i++) {
      const angle = (i / WAVE.points) * Math.PI * 2;
      const wave =
        0.7 * Math.sin(WAVE.mainWaves * angle + t * WAVE.mainSpin) + 0.3 * Math.sin(WAVE.sideWaves * angle + t * WAVE.sideSpin);
      const r = Math.max(0, radius * (1 + WAVE.depth * wave));
      vertices.push(`${(x + r * Math.cos(angle)).toFixed(1)}px ${(y + r * Math.sin(angle)).toFixed(1)}px`);
    }
    frames.push({ clipPath: `polygon(${vertices.join(", ")})` });
  }
  return frames;
}

let currentSeq = 0;

export function reveal(apply: () => void | Promise<void>, origin?: Element | null): void {
  const root = document.documentElement;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof document.startViewTransition !== "function" || !(origin instanceof Element) || reduced || document.hidden) {
    void apply();
    return;
  }

  const box = origin.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const cover = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));

  const seq = ++currentSeq;
  root.classList.add("theme-reveal");
  let transition: ViewTransition;
  try {
    transition = document.startViewTransition(apply);
  } catch {
    if (seq === currentSeq) root.classList.remove("theme-reveal");
    void apply();
    return;
  }
  transition.ready
    .then(() => {
      if (seq !== currentSeq) return;
      root.animate(waveFrames(x, y, cover), {
        duration: WAVE.duration,
        easing: "linear",
        pseudoElement: "::view-transition-new(root)",
      });
    })
    .catch(() => {});
  transition.finished.catch(() => {}).then(() => {
    if (seq === currentSeq) root.classList.remove("theme-reveal");
  });
}
