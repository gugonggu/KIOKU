"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

/** A horizontal row of day links that scrolls itself so the selected day is fully visible, also on a 390px phone. */
export function DayStrip({ selected, label, children }: { selected: string | null; label: string; children: ReactNode }) {
  const strip = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const row = strip.current;
    const current = row?.querySelector<HTMLElement>("[aria-current]");
    if (!row || !current) return;
    const frame = row.getBoundingClientRect();
    const card = current.getBoundingClientRect();
    const gap = 8;
    // Only the strip scrolls; the page keeps its position.
    if (card.left < frame.left + gap) row.scrollLeft -= frame.left + gap - card.left;
    else if (card.right > frame.right - gap) row.scrollLeft += card.right - (frame.right - gap);
  }, [selected]);
  return <nav ref={strip} className="editorial-days overview-strip" aria-label={label} data-selected-day={selected ?? undefined}>{children}</nav>;
}
