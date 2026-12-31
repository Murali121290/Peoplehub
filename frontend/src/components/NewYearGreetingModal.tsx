import React, { useEffect, useState } from 'react';
import { Sparkles, X } from 'lucide-react';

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
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-fadeIn">
      <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-2xl border border-amber-100">
        {/* Close button */}
        <button
          onClick={handleClose}
          aria-label="Close New Year greeting"
          className="absolute right-3 top-3 z-10 rounded-full bg-white/20 p-1.5 text-white hover:bg-white/30 transition-colors"
        >
          <X className="h-4 w-4" />
        </button>

        {/* Festive Header */}
        <div className="relative bg-gradient-to-br from-indigo-900 via-purple-800 to-amber-600 px-6 py-8 text-center text-white">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-white/15 ring-2 ring-amber-300/60">
            <Sparkles className="h-7 w-7 text-amber-300" />
          </div>
          <span className="inline-block rounded-full bg-amber-400/20 px-3 py-0.5 text-xs font-semibold tracking-wider text-amber-200 border border-amber-300/30">
            HAPPY NEW YEAR {currentYear}
          </span>
          <h2 className="mt-3 text-2xl font-bold tracking-tight">
            Cheers to {currentYear}, {displayName}!
          </h2>
        </div>

        {/* Body */}
        <div className="px-6 py-6 text-center space-y-4">
          <p className="text-sm text-neutral-600 leading-relaxed">
            Wishing you a year filled with growth, collaboration, good health, and
            new milestones. Thank you for being a valued part of our team!
          </p>

          <button
            onClick={handleClose}
            className="w-full rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 px-5 py-2.5 text-sm font-semibold text-white shadow-md hover:from-indigo-700 hover:to-purple-700 transition-all"
          >
            Continue to PeopleHub
          </button>
        </div>
      </div>
    </div>
  );
};

export default NewYearGreetingModal;
