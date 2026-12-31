import React, { useMemo } from 'react';

interface Particle {
  id: number;
  left: number;
  delay: number;
  duration: number;
  size: number;
  color: string;
  shape: 'circle' | 'rect' | 'spark';
}

const COLORS = [
  '#f59e0b', // amber
  '#ec4899', // pink
  '#6366f1', // indigo
  '#10b981', // emerald
  '#3b82f6', // blue
  '#eab308', // yellow
];

export const NewYearCelebrationOverlay: React.FC = () => {
  const now = new Date();
  const isNewYearDay = now.getMonth() === 0 && now.getDate() === 1;

  const particles = useMemo<Particle[]>(() => {
    return Array.from({ length: 28 }, (_, i) => ({
      id: i,
      left: (i * 3.7 + (i % 5) * 4) % 100,
      delay: (i * 0.45) % 8,
      duration: 6 + (i % 5) * 1.4,
      size: 6 + (i % 4) * 2,
      color: COLORS[i % COLORS.length],
      shape: i % 3 === 0 ? 'spark' : i % 2 === 0 ? 'circle' : 'rect',
    }));
  }, []);

  if (!isNewYearDay) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
    >
      <style>{`
        @keyframes nyFall {
          0% {
            transform: translateY(-10vh) rotate(0deg);
            opacity: 0;
          }
          10% {
            opacity: 0.85;
          }
          90% {
            opacity: 0.85;
          }
          100% {
            transform: translateY(105vh) rotate(360deg);
            opacity: 0;
          }
        }
        @keyframes nyPulse {
          0%, 100% {
            transform: scale(0.85);
            opacity: 0.45;
          }
          50% {
            transform: scale(1.2);
            opacity: 0.9;
          }
        }
      `}</style>

      {particles.map((p) => (
        <span
          key={p.id}
          style={{
            position: 'absolute',
            top: '-20px',
            left: `${p.left}%`,
            width: `${p.size}px`,
            height: p.shape === 'rect' ? `${p.size * 1.5}px` : `${p.size}px`,
            backgroundColor: p.shape === 'spark' ? 'transparent' : p.color,
            borderRadius: p.shape === 'circle' ? '9999px' : '2px',
            color: p.color,
            fontSize: p.shape === 'spark' ? `${p.size + 4}px` : undefined,
            lineHeight: 1,
            animation: `nyFall ${p.duration}s linear ${p.delay}s infinite`,
          }}
        >
          {p.shape === 'spark' ? '✦' : null}
        </span>
      ))}

      {/* Subtle corner sparkles */}
      <span
        className="absolute left-6 top-6 text-amber-400 text-xl select-none"
        style={{ animation: 'nyPulse 2.8s ease-in-out infinite' }}
      >
        ✨
      </span>
      <span
        className="absolute right-8 top-10 text-amber-400 text-lg select-none"
        style={{ animation: 'nyPulse 3.2s ease-in-out 0.8s infinite' }}
      >
        🎉
      </span>
    </div>
  );
};

export default NewYearCelebrationOverlay;
