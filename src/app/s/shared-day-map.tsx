"use client";

import { MapPinOff } from "lucide-react";
import { useState } from "react";
import type { DayPin, GeoPoint } from "@/lib/trip-day-map";
import { dayMapFit, MapCanvas } from "../trips/[tripId]/map/map-canvas";

/** The selected day's shared stops on a map, framed for that date only; other days' places never appear. */
export function SharedDayMap({ date, pins, route, unlocated }: { date: string; pins: DayPin[]; route: GeoPoint[][]; unlocated: number }) {
  const [selection, setSelection] = useState<{ date: string; id?: string }>({ date });
  const selected = selection.date === date ? pins.find(({ id }) => id === selection.id) : undefined;
  if (!pins.length) return <div className="day-map-empty shared-day-map-empty" role="status">
    <MapPinOff size={22} aria-hidden />
    <p>이 날짜에는 지도에 표시할 좌표가 없어요.</p>
    <p className="plan-meta">일정과 장소 주소, 길찾기 링크로 확인할 수 있어요.</p>
  </div>;
  return <div className="shared-map shared-day-map" data-shared-day-map={date}>
    <MapCanvas pins={pins} route={route} selected={selected?.id} onSelect={(id) => setSelection({ date, id })}
      showLocation={false} fitKey={date} fitting={dayMapFit} reveal refitLabel="다시 맞추기" />
    <p className="plan-meta">
      {route.length ? "점선은 방문 순서예요." : "핀 번호는 이날 방문 순서예요."} 실제 이동 경로는 길찾기에서 확인하세요.
      {unlocated > 0 && ` 좌표가 없는 장소 ${unlocated}곳은 목록에서 확인하세요.`}
    </p>
    {selected && <p className="plan-meta" role="status">선택한 장소 · {selected.label}</p>}
  </div>;
}
