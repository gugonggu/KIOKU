"use client";

import { ChevronDown, Map as MapIcon, MapPinOff } from "lucide-react";
import Link from "next/link";
import { createContext, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DayPin, DayStop, GeoPoint } from "@/lib/trip-day-map";
import { MapCanvas, type MapFit } from "../map/map-canvas";

type DayMapValue = {
  stops: ReadonlyMap<string, DayStop>;
  selected?: string;
  highlighted?: string;
  select: (scheduleId: string) => void;
  highlight: (scheduleId?: string) => void;
  choosePlace: (placeId: string) => void;
};

const DayMapContext = createContext<DayMapValue | null>(null);

/** Selection shared by the day's schedule rows and its map; null outside the day view. */
export function useDayMap() {
  return useContext(DayMapContext);
}

/** Scrolls a schedule row into the part of the screen that the sticky map and the bottom tabs leave free. */
function revealRow(row: HTMLElement) {
  const box = row.getBoundingClientRect();
  let top = 12;
  const dock = document.querySelector<HTMLElement>("[data-day-map]")?.getBoundingClientRect();
  if (dock && dock.left < box.right && dock.right > box.left && dock.top < box.top) top = Math.max(top, dock.bottom + 12);
  const tabs = document.querySelector<HTMLElement>(".editorial-tabs");
  const tabsTop = tabs && getComputedStyle(tabs).display !== "none" ? tabs.getBoundingClientRect().top : window.innerHeight;
  const bottom = Math.min(window.innerHeight, tabsTop) - 12;
  const delta = box.top < top ? box.top - top : box.bottom > bottom ? Math.min(box.bottom - bottom, box.top - top) : 0;
  if (delta) window.scrollBy({ top: delta, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

/**
 * Keeps the list where the user was reading when the phone map opens or closes: the selected row, or else the first row
 * visible under the map, stays at the same distance below the map (or moves up just enough to stay above the bottom tabs).
 */
function keepListPosition(dock: HTMLElement, change: () => void) {
  const rows = [...document.querySelectorAll<HTMLElement>("[data-schedule-id]")];
  const tabsTop = () => {
    const tabs = document.querySelector<HTMLElement>(".editorial-tabs");
    return tabs && getComputedStyle(tabs).display !== "none" ? tabs.getBoundingClientRect().top : window.innerHeight;
  };
  const top = dock.getBoundingClientRect().bottom;
  const shown = (row: HTMLElement) => {
    const box = row.getBoundingClientRect();
    return box.bottom > top && box.top < tabsTop();
  };
  const selected = rows.find((row) => row.hasAttribute("data-map-selected"));
  const anchor = selected && shown(selected) ? selected : rows.find(shown);
  const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
  change();
  if (!anchor) return;
  requestAnimationFrame(() => {
    // The map scrolls with the page until it sticks, so settle in a few steps.
    for (let step = 0; step < 3; step++) {
      const dockBottom = dock.getBoundingClientRect().bottom;
      const box = anchor.getBoundingClientRect();
      const room = tabsTop() - dockBottom - 12;
      const target = dockBottom + Math.max(0, Math.min(offset, room - Math.min(box.height, room)));
      const delta = Math.round(box.top - target);
      if (Math.abs(delta) < 2) return;
      const before = window.scrollY;
      window.scrollBy({ top: delta, behavior: "instant" });
      if (window.scrollY === before) return;
    }
  });
}

export function DayMapProvider({ date, stops, initialSelected, children }: {
  date: string; stops: DayStop[]; initialSelected?: string; children: ReactNode;
}) {
  const stopMap = useMemo(() => new Map(stops.map((stop) => [stop.scheduleId, stop])), [stops]);
  const [selection, setSelection] = useState({ date, id: initialSelected, from: initialSelected });
  const [hover, setHover] = useState<{ date: string; id?: string }>({ date });
  // A new date, or a return link that names a schedule, replaces the selection.
  if (selection.from !== initialSelected || selection.date !== date) {
    setSelection({ date, id: initialSelected, from: initialSelected });
  }
  const selected = selection.date === date && selection.id && stopMap.has(selection.id) ? selection.id : undefined;
  const highlighted = hover.date === date && hover.id && stopMap.has(hover.id) ? hover.id : undefined;
  const value = useMemo<DayMapValue>(() => ({
    stops: stopMap, selected, highlighted,
    select: (id) => setSelection((current) => ({ ...current, id })),
    highlight: (id) => setHover({ date, id }),
    choosePlace: (placeId) => {
      // A place visited more than once moves to its next visit on each pin press.
      const visits = stops.filter((stop) => stop.placeId === placeId);
      if (!visits.length) return;
      const current = visits.findIndex((stop) => stop.scheduleId === selected);
      const next = visits[(current + 1) % visits.length];
      setSelection((before) => ({ ...before, id: next.scheduleId }));
      // Measure after the row shows its selected actions.
      requestAnimationFrame(() => {
        const row = document.getElementById(`schedule-${next.scheduleId}`);
        if (row) revealRow(row);
      });
    },
  }), [stopMap, stops, selected, highlighted, date]);
  return <DayMapContext value={value}>{children}</DayMapContext>;
}

const compactQuery = "(max-width: 839px)";
function subscribeCompact(notify: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

// The phone map panel remembers whether it was open on this device. Storage can be unavailable; memory then keeps the choice.
const openKey = "kioku.dayMap.open";
const openListeners = new Set<() => void>();
let openInMemory: boolean | undefined;
function readOpen() {
  if (openInMemory !== undefined) return openInMemory;
  try { return window.localStorage.getItem(openKey) === "1"; } catch { return false; }
}
function writeOpen(open: boolean) {
  openInMemory = open;
  try { window.localStorage.setItem(openKey, open ? "1" : "0"); } catch { /* keep the in-memory value */ }
  openListeners.forEach((notify) => notify());
}
function subscribeOpen(notify: () => void) {
  openListeners.add(notify);
  return () => { openListeners.delete(notify); };
}

// A day's stops are close together: frame them at street level rather than at the whole-trip scale.
const dayFit: MapFit = { single: 16, max: 16, padding: 56 };

export function DayMapPanel({ date, pins, route, unlocated, linked, scheduled, placesHref }: {
  date: string; pins: DayPin[]; route: GeoPoint[][]; unlocated: number; linked: number; scheduled: number; placesHref: string;
}) {
  const map = useDayMap();
  const compact = useSyncExternalStore(subscribeCompact, () => window.matchMedia(compactQuery).matches, () => true);
  const open = useSyncExternalStore(subscribeOpen, readOpen, () => false);
  // Once opened, the phone map stays mounted while collapsed so its position and zoom survive.
  const [kept, setKept] = useState(false);
  const selectedStop = map?.selected ? map.stops.get(map.selected) : undefined;
  const highlightedStop = map?.highlighted ? map.stops.get(map.highlighted) : undefined;
  const fitKey = useMemo(() => `${date}|${pins.map(({ id }) => id).sort().join(",")}`, [date, pins]);
  const mounted = pins.length > 0 && (!compact || open || kept);
  const summary = pins.length ? `지도 핀 ${pins.length}곳${unlocated ? ` · 위치 미등록 일정 ${unlocated}개` : ""}`
    : linked ? `위치 미등록 일정 ${unlocated}개` : "지도에 표시할 장소 없음";

  return <section className="day-map" data-day-map data-open={open || undefined} aria-label="이날의 지도">
    <div className="day-map-bar">
      <button type="button" className="day-map-toggle" aria-expanded={open} aria-controls="day-map-body"
        onClick={(event) => {
          const dock = event.currentTarget.closest<HTMLElement>("[data-day-map]");
          const change = () => { setKept(true); writeOpen(!open); };
          if (dock) keepListPosition(dock, change);
          else change();
        }}>
        <MapIcon size={17} aria-hidden /><span>{open ? "지도 접기" : "지도 펼치기"}</span>
        <ChevronDown size={16} aria-hidden className="day-map-chevron" />
      </button>
      <span className="plan-meta">{summary}</span>
    </div>
    <div id="day-map-body" className="day-map-body">
      {pins.length ? <>
        {mounted ? <MapCanvas pins={pins} route={route} selected={selectedStop?.placeId} highlighted={highlightedStop?.placeId}
          onSelect={(placeId) => map?.choosePlace(placeId)} fitKey={fitKey} fitting={dayFit} reveal refitLabel="다시 맞추기" />
          : <div className="day-map-placeholder" aria-hidden />}
        <p className="plan-meta day-map-legend">
          {route.length ? "점선은 방문 순서예요." : "핀 번호는 이날 방문 순서예요."} 실제 이동 경로는 일정의 길찾기에서 확인하세요.
        </p>
        {selectedStop && !selectedStop.located && <p className="plan-meta day-map-note" role="status">
          ‘{selectedStop.name}’은 좌표가 없어 지도에 표시되지 않아요.</p>}
      </> : <div className="day-map-empty">
        <MapPinOff size={22} aria-hidden />
        <p>{linked ? `이날 일정에 연결된 장소에 좌표가 없어 지도에 표시할 수 없어요.`
          : scheduled ? "이날 일정에 연결된 장소가 없어요." : "일정을 추가하면 이날의 지도를 볼 수 있어요."}</p>
        <p className="plan-meta">{linked ? "일정의 ‘위치 등록’에서 지도 위치를 고르거나 좌표를 입력하면 핀이 나타나요."
          : "일정을 수정해 장소를 연결하고 위치를 등록하면 지도에 표시돼요."}</p>
        <Link className="quiet-link" href={placesHref}>장소와 지도에서 위치 관리</Link>
      </div>}
    </div>
  </section>;
}
