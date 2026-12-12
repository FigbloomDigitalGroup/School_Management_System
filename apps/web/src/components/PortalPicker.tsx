import type { CSSProperties } from "react";
import { PORTALS, type Portal } from "../lib/portals";

/** "Welcome back": the first step of sign-in, one card per portal. Picking one only decides which sign-in form comes next. */
export function PortalPicker({ onPick }: { onPick: (id: Portal) => void }) {
  return (
    <div className="animate-rise">
      <h2 className="text-[22px] font-semibold tracking-tight">Welcome back</h2>
      <p className="mt-1 text-body text-ink-muted">Choose your portal to sign in.</p>
      <div className="mt-5 grid gap-2.5">
        {PORTALS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p.id)}
            // each card previews its own portal colour on hover
            style={{ "--portal": p.accent } as CSSProperties}
            className="group flex items-center gap-3.5 rounded-xl border border-line bg-white p-2.5 pr-4 text-left transition-all hover:-translate-y-px hover:border-[var(--portal)] hover:shadow-sm"
          >
            <span className="grid h-14 w-[76px] shrink-0 place-items-center rounded-lg" style={{ backgroundColor: p.tint }}>
              <img src={p.art} alt="" className="h-12 w-[68px] object-contain" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-body font-semibold">{p.label} portal</span>
              <span className="block truncate text-[12px] text-ink-muted">{p.blurb}</span>
            </span>
            <span aria-hidden className="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--portal)]">→</span>
          </button>
        ))}
      </div>
    </div>
  );
}
