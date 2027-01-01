import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * Google-style fireworks over the page on New Year's Day (1 January, every year).
 * Plays for 15 seconds each time the user lands on one of FIREWORK_PATHS, then disappears.
 * Clicks pass through, so the page stays usable while it plays.
 * Preview on any day: add ?fireworks=1 to one of those URLs.
 */
const FIREWORK_PATHS = ['/login', '/manager-dashboard', '/employee-dashboard'];
const DURATION_MS = 15000;
const COLORS = ['#fcd34d', '#f59e0b', '#f472b6', '#a78bfa', '#60a5fa', '#34d399', '#f87171', '#ffffff'];

type Rocket = { x: number; y: number; vx: number; vy: number; targetY: number; color: string };
type YearDot = { x: number; y: number; sx: number; sy: number; tx: number; ty: number; vx: number; vy: number; age: number; color: string; size: number; phase: number };
type Spark = {
  x: number; y: number; vx: number; vy: number; life: number; max: number; color: string; size: number;
  drag?: number; gravity?: number; split?: boolean; crackle?: boolean; strobe?: boolean;
};
type Flash = { x: number; y: number; r: number; life: number; color: string };

export const NewYearCelebrationOverlay: React.FC = () => {
  const { pathname, search } = useLocation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [playing, setPlaying] = useState(false);

  const now = new Date();
  const isNewYearDay = now.getMonth() === 0 && now.getDate() === 1;
  const isPreview = new URLSearchParams(search).has('fireworks');
  const onTargetPage = FIREWORK_PATHS.includes(pathname.replace(/\/+$/, '') || '/');
  // On 1 Jan this is the new year; in a December preview, show the coming year.
  const year = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();

  // Start (or restart) every time the user reaches one of the pages
  useEffect(() => {
    if (!onTargetPage || !(isNewYearDay || isPreview)) { setPlaying(false); return; }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    setPlaying(true);
    const t = setTimeout(() => setPlaying(false), DURATION_MS);
    return () => clearTimeout(t);
  }, [pathname, onTargetPage, isNewYearDay, isPreview]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!playing || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let w = 0, h = 0;
    const resize = () => {
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const rockets: Rocket[] = [];
    const sparks: Spark[] = [];
    const started = performance.now();
    const launchUntil = started + DURATION_MS - 2000; // stop launching so the last bursts fade out in time

    const launch = () => {
      const x = w * (0.1 + Math.random() * 0.8);
      rockets.push({
        x, y: h + 10,
        vx: (Math.random() - 0.5) * 1.5,
        vy: -(Math.sqrt(h) * 0.55 + Math.random() * 3),
        targetY: h * (0.1 + Math.random() * 0.4),
        color: COLORS[(Math.random() * COLORS.length) | 0],
      });
    };

    const flashes: Flash[] = [];
    const pick = () => COLORS[(Math.random() * COLORS.length) | 0];
    const add = (x: number, y: number, a: number, sp: number, color: string, max: number, extra: Partial<Spark> = {}) =>
      sparks.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: max, max, color, size: Math.random() * 1.5 + 1.2, ...extra });

    // Many cracker styles, picked at random for each burst
    const TYPES = ['peony', 'ring', 'doubleRing', 'willow', 'crossette', 'crackle', 'palm', 'heart', 'strobe', 'chrysanthemum'] as const;
    const burst = (x: number, y: number, color: string, forced?: typeof TYPES[number]) => {
      const type = forced || TYPES[(Math.random() * TYPES.length) | 0];
      const second = pick();
      flashes.push({ x, y, r: 6, life: 12, color });
      const TAU = Math.PI * 2;
      switch (type) {
        case 'ring': {
          const n = 70, tilt = Math.random() * TAU, squash = 0.4 + Math.random() * 0.6;
          for (let i = 0; i < n; i++) {
            const a = (TAU * i) / n, sp = 4.6;
            const vx = Math.cos(a) * sp, vy = Math.sin(a) * sp * squash;
            sparks.push({ x, y, vx: vx * Math.cos(tilt) - vy * Math.sin(tilt), vy: vx * Math.sin(tilt) + vy * Math.cos(tilt), life: 70, max: 70, color, size: 1.8 });
          }
          break;
        }
        case 'doubleRing':
          for (let i = 0; i < 60; i++) add(x, y, (TAU * i) / 60, 5.2, color, 70);
          for (let i = 0; i < 40; i++) add(x, y, (TAU * i) / 40, 2.8, second, 60);
          break;
        case 'willow': // long golden drooping trails
          for (let i = 0; i < 90; i++) add(x, y, Math.random() * TAU, Math.random() * 3.5 + 1, i % 3 ? '#fcd34d' : '#fde68a', 140 + Math.random() * 40, { drag: 0.985, gravity: 0.025, size: 1.3 });
          break;
        case 'crossette': // sparks that split into four mid-air
          for (let i = 0; i < 16; i++) add(x, y, (TAU * i) / 16, 4.2, color, 38, { split: true, size: 2.4 });
          break;
        case 'crackle': // glitter that pops into tiny white crackles
          for (let i = 0; i < 90; i++) add(x, y, Math.random() * TAU, Math.random() * 4.5 + 1, i % 2 ? color : '#ffffff', 45 + Math.random() * 25, { crackle: true });
          break;
        case 'palm': // few thick arms with trailing sparks
          for (let i = 0; i < 9; i++) add(x, y, (TAU * i) / 9 + Math.random() * 0.2, 6, color, 85, { size: 3.2, drag: 0.975, gravity: 0.05 });
          for (let i = 0; i < 40; i++) add(x, y, Math.random() * TAU, Math.random() * 2, second, 50);
          break;
        case 'heart':
          for (let i = 0; i < 80; i++) {
            const t = (TAU * i) / 80;
            const hx = 16 * Math.pow(Math.sin(t), 3);
            const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
            sparks.push({ x, y, vx: hx * 0.28, vy: hy * 0.28, life: 70, max: 70, color: i % 5 ? '#f472b6' : '#fda4af', size: 1.8, drag: 0.95, gravity: 0.02 });
          }
          break;
        case 'strobe': // blinking white/colour sparks
          for (let i = 0; i < 70; i++) add(x, y, Math.random() * TAU, Math.random() * 4 + 1, i % 2 ? '#ffffff' : color, 80 + Math.random() * 30, { strobe: true, drag: 0.96 });
          break;
        case 'chrysanthemum': // dense two-colour sphere
          for (let i = 0; i < 160; i++) add(x, y, Math.random() * TAU, Math.random() * 5.5 + 0.5, i % 2 ? color : second, 60 + Math.random() * 40, { size: 1.1 });
          break;
        default: { // peony
          const n = 80 + ((Math.random() * 50) | 0);
          for (let i = 0; i < n; i++) add(x, y, (TAU * i) / n + Math.random() * 0.05, Math.random() * 5 + 1, i % 4 === 0 ? second : color, 55 + Math.random() * 45);
        }
      }
    };

    // ---- Year written in sparks (e.g. "2027") ----
    const GOLD = ['#fde68a', '#fcd34d', '#fbbf24', '#f59e0b', '#fff7d6'];
    const yearDots: YearDot[] = [];
    const yearRockets: { x: number; y: number; vy: number; targetY: number }[] = [];
    const textPoints = (text: string) => {
      const fs = Math.max(56, Math.min(w * 0.085, 120));
      const off = document.createElement('canvas');
      off.width = Math.ceil(fs * text.length * 0.9); off.height = Math.ceil(fs * 1.7);
      const o = off.getContext('2d')!;
      o.fillStyle = '#fff'; o.textAlign = 'center'; o.textBaseline = 'middle';
      o.font = `italic 900 ${fs}px "Segoe Script", "Brush Script MT", Inter, "Segoe UI", cursive`;
      o.translate(off.width / 2, off.height / 2); o.rotate(-0.12); // slight hand-written tilt, like the reference
      o.fillText(text, 0, 0);
      const data = o.getImageData(0, 0, off.width, off.height).data;
      const gap = Math.max(2, Math.round(fs / 40)); // dense glitter
      const pts: { x: number; y: number }[] = [];
      for (let y = 0; y < off.height; y += gap)
        for (let x = 0; x < off.width; x += gap)
          if (data[(y * off.width + x) * 4 + 3] > 128) pts.push({ x: x - off.width / 2, y: y - off.height / 2 });
      return pts;
    };
    const yearBurst = (cx: number, cy: number) => {
      for (const p of textPoints(String(year))) {
        yearDots.push({ x: cx, y: cy, sx: cx, sy: cy, tx: cx + p.x, ty: cy + p.y, vx: 0, vy: 0, age: 0,
          color: GOLD[(Math.random() * GOLD.length) | 0], size: Math.random() * 0.9 + 0.7, phase: Math.random() * 6.28 });
      }
      burst(cx, cy, '#fcd34d', 'peony'); // gold flash behind the digits
    };
    // Like the reference: "2027" pops several times, each in a different spot (x, y as screen fractions)
    const YEAR_SPOTS = [[0.55, 0.18], [0.3, 0.55], [0.72, 0.5], [0.5, 0.35]];
    const launchYear = (fx: number, fy: number) => yearRockets.push({ x: w * fx, y: h + 10, vy: -(Math.sqrt(h * (1 - fy)) * 0.75 + 2), targetY: h * fy });
    const yearTimers = [2000, 5500, 8500, 10800].map((ms, i) => setTimeout(() => launchYear(YEAR_SPOTS[i][0], YEAR_SPOTS[i][1]), ms));

    // Opening salvo, then a steady show
    [0.2, 0.5, 0.8].forEach((p, i) => setTimeout(() => rockets.push({ x: w * p, y: h + 10, vx: 0, vy: -(Math.sqrt(h) * 0.6), targetY: h * 0.22, color: COLORS[i] }), i * 250));
    let nextLaunch = started + 700;

    let raf = 0;
    const tick = (t: number) => {
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'lighter';

      if (t < launchUntil && t >= nextLaunch && rockets.length < 8) {
        // Build up: a few rockets at first, a full sky near the end
        const p = (t - started) / DURATION_MS;
        const count = p < 0.3 ? 1 : p < 0.6 ? 1 + (Math.random() < 0.5 ? 1 : 0) : 2 + (Math.random() < 0.6 ? 1 : 0);
        for (let c = 0; c < count; c++) launch();
        nextLaunch = t + (p < 0.3 ? 900 : p < 0.6 ? 650 : 380) + Math.random() * 300;
      }

      for (let i = yearRockets.length - 1; i >= 0; i--) {
        const r = yearRockets[i];
        const py = r.y;
        r.y += r.vy; r.vy *= 0.985;
        ctx.globalAlpha = 1; ctx.strokeStyle = '#fde68a'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(r.x, py + 18); ctx.lineTo(r.x, r.y); ctx.stroke();
        if (r.y <= r.targetY || r.vy > -1.2) { yearBurst(r.x, r.y); yearRockets.splice(i, 1); }
      }

      // Year dots: pop into their letter position (0-18), glitter (18-110), then drift down and fade (110-260)
      for (let i = yearDots.length - 1; i >= 0; i--) {
        const d = yearDots[i];
        d.age++;
        let alpha = 1;
        if (d.age <= 18) {
          const e = 1 - Math.pow(1 - d.age / 18, 3); // ease-out
          d.x = d.sx + (d.tx - d.sx) * e; d.y = d.sy + (d.ty - d.sy) * e;
        } else if (d.age <= 110) {
          d.x = d.tx + Math.sin(d.age * 0.05 + d.phase) * 0.6;
          d.y = d.ty + Math.cos(d.age * 0.04 + d.phase) * 0.6;
          alpha = Math.random() < 0.08 ? 0.35 : 0.85 + Math.sin(d.age * 0.3 + d.phase) * 0.15;
        } else {
          d.vy += 0.018; d.vx += (Math.random() - 0.5) * 0.08; // slow glittery drift
          d.x += d.vx; d.y += d.vy;
          alpha = Math.max(0, 1 - (d.age - 110) / 150) * (Math.random() < 0.15 ? 0.3 : 1);
        }
        if (alpha <= 0) { yearDots.splice(i, 1); continue; }
        ctx.globalAlpha = alpha; ctx.fillStyle = d.color;
        ctx.beginPath(); ctx.arc(d.x, d.y, d.size, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = alpha * 0.25;
        ctx.beginPath(); ctx.arc(d.x, d.y, d.size * 2.2, 0, Math.PI * 2); ctx.fill();
      }

      for (let i = rockets.length - 1; i >= 0; i--) {
        const r = rockets[i];
        const px = r.x, py = r.y;
        r.x += r.vx; r.y += r.vy; r.vy *= 0.985;
        ctx.globalAlpha = 0.9; ctx.strokeStyle = r.color; ctx.lineWidth = 2.2;
        ctx.beginPath(); ctx.moveTo(px - r.vx * 4, py - r.vy * 4); ctx.lineTo(r.x, r.y); ctx.stroke();
        if (Math.random() < 0.6) sparks.push({ x: r.x, y: r.y, vx: (Math.random() - 0.5) * 0.8, vy: Math.random() * 1.2, life: 22, max: 22, color: '#fde68a', size: 1 }); // ember trail
        if (r.y <= r.targetY || r.vy > -1.2) { burst(r.x, r.y, r.color); rockets.splice(i, 1); }
      }

      for (let i = sparks.length - 1; i >= 0; i--) {
        const s = sparks[i];
        const px = s.x, py = s.y;
        const dr = s.drag ?? 0.965;
        s.vx *= dr; s.vy = s.vy * dr + (s.gravity ?? 0.06); // drag + gravity
        s.x += s.vx; s.y += s.vy; s.life--;
        const k = s.life / s.max;
        let flicker = k < 0.3 ? (Math.random() < 0.5 ? 0.3 : 1) : 1;
        if (s.strobe) flicker = (s.life >> 2) % 2 ? 1 : 0.1;
        if (s.life <= 0 && s.split) {
          for (let q = 0; q < 4; q++) add(s.x, s.y, (Math.PI / 2) * q + Math.PI / 4, 2.6, s.color === '#ffffff' ? pick() : s.color, 45, { size: 1.4 });
        }
        if (s.life <= 0 && s.crackle) {
          for (let q = 0; q < 3; q++) add(s.x, s.y, Math.random() * Math.PI * 2, Math.random() * 1.6, '#ffffff', 10 + Math.random() * 6, { size: 0.9, gravity: 0 });
        }
        ctx.globalAlpha = Math.max(0, k) * flicker;
        ctx.strokeStyle = s.color; ctx.lineWidth = s.size * k + 0.4;
        ctx.beginPath(); ctx.moveTo(px - s.vx * 1.5, py - s.vy * 1.5); ctx.lineTo(s.x, s.y); ctx.stroke();
        if (s.life <= 0) sparks.splice(i, 1);
      }

      for (let i = flashes.length - 1; i >= 0; i--) {
        const f = flashes[i];
        f.life--; f.r += 5;
        const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r);
        g.addColorStop(0, f.color); g.addColorStop(1, 'transparent');
        ctx.globalAlpha = (f.life / 12) * 0.35; ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2); ctx.fill();
        if (f.life <= 0) flashes.splice(i, 1);
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => { cancelAnimationFrame(raf); yearTimers.forEach(clearTimeout); window.removeEventListener('resize', resize); };
  }, [playing, year]);

  if (!playing) return null;

  return (
    <>
    <style>{`@keyframes nyFwFade { 0%, 88% { opacity: 1 } 100% { opacity: 0 } }`}</style>
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[90] h-screen w-screen"
      style={{ animation: 'nyFwFade 15s linear forwards' }}
    />
    </>
  );
};

export default NewYearCelebrationOverlay;
