import React, { useEffect, useState } from 'react';
import { Sparkles, X, ArrowRight } from 'lucide-react';

interface NewYearGreetingModalProps {
  userId?: string | number;
  userName?: string;
}

export const NewYearGreetingModal: React.FC<NewYearGreetingModalProps> = ({
  userId,
  userName,
}) => {
  const [isOpen, setIsOpen] = useState(false);

  const now = new Date();
  const currentYear = now.getFullYear();
  const isNewYearDay = now.getMonth() === 0 && now.getDate() === 1;
  const storageKey = `new_year_greeting_${currentYear}_${userId ?? 'guest'}`;

  useEffect(() => {
    if (!isNewYearDay) return;
    try {
      const seen = localStorage.getItem(storageKey);
      if (!seen) {
        setIsOpen(true);
      }
    } catch {
      setIsOpen(true);
    }
  }, [isNewYearDay, storageKey]);

  const handleClose = () => {
    try {
      localStorage.setItem(storageKey, '1');
    } catch {
      // ignore storage errors
    }
    setIsOpen(false);
  };

  if (!isOpen) return null;

  const displayName = userName?.trim() || 'Team';

  return (
    <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center overflow-hidden bg-gradient-to-br from-slate-950 via-indigo-950 to-purple-950 text-white p-6">
      {/* Ambient glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-amber-500/20 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-32 right-1/4 h-96 w-96 rounded-full bg-purple-500/20 blur-3xl"
      />

      {/* Close button */}
      <button
        onClick={handleClose}
        aria-label="Close New Year greeting"
        className="absolute right-6 top-6 z-10 rounded-full bg-white/10 p-2.5 text-white/80 hover:bg-white/20 hover:text-white transition-colors"
      >
        <X className="h-5 w-5" />
      </button>

      {/* Full-page centered content */}
      <div className="relative z-10 mx-auto flex max-w-2xl flex-col items-center text-center">
        <div className="mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-gradient-to-br from-amber-400/25 to-purple-500/25 ring-2 ring-amber-300/60 shadow-lg shadow-amber-500/20">
          <Sparkles className="h-10 w-10 text-amber-300" />
        </div>

        <span className="inline-flex items-center gap-2 rounded-full border border-amber-300/30 bg-amber-400/15 px-4 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-amber-200">
          🎉 Happy New Year {currentYear} 🎉
        </span>

        <h1 className="mt-6 bg-gradient-to-r from-white via-amber-100 to-amber-300 bg-clip-text text-4xl font-extrabold tracking-tight text-transparent sm:text-6xl">
          Cheers to {currentYear}, {displayName}!
        </h1>

        <p className="mt-6 max-w-xl text-base leading-relaxed text-indigo-100/85 sm:text-lg">
          Wishing you a year filled with growth, collaboration, good health, and
          new milestones. Thank you for being a valued part of our team—let’s
          make {currentYear} our best year yet!
        </p>

        <button
          onClick={handleClose}
          className="mt-10 inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-amber-400 to-amber-500 px-8 py-3.5 text-base font-semibold text-slate-950 shadow-xl shadow-amber-500/25 hover:from-amber-300 hover:to-amber-400 transition-all"
        >
          Continue to PeopleHub
          <ArrowRight className="h-5 w-5" />
        </button>
      </div>
    </div>
  );
};

export default NewYearGreetingModal;
