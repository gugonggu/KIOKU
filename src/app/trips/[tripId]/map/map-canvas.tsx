"use client";

import type { GeoJSONSource, Map as MapLibre, MapMouseEvent, Marker } from "maplibre-gl";
import { LocateFixed, Maximize } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { mapLatitudeLimit, type GeoPoint } from "@/lib/trip-day-map";

export { mapLatitudeLimit };
/** `badge` replaces the visible number, for example "1·4" for a place visited twice. */
export type MapPin = { id: string; label: string; point: [number, number]; number: number; badge?: string };
const styleUrl = "https://tiles.openfreemap.org/styles/liberty";

/** How the map frames pins: the default suits a whole trip; a day view frames a few nearby stops. */
export type MapFit = { single: number; max: number; padding: number };
const tripFit: MapFit = { single: 13, max: 13, padding: 44 };
/** A day's stops are close together: frame them at street level rather than at the whole-trip scale. */
export const dayMapFit: MapFit = { single: 16, max: 16, padding: 56 };

export function MapCanvas({ pins, selected, highlighted, onSelect, showLocation = true, onPick, route, start, fitKey, fitting = tripFit,
  reveal = false, refitLabel }: {
  pins: MapPin[]; selected?: string; onSelect?: (id: string, nearby: MapPin[]) => void; showLocation?: boolean;
  onPick?: (point: GeoPoint) => void; route?: GeoPoint[][];
  /** Where an empty map opens, for example the middle of the trip's saved places. */
  start?: GeoPoint;
  /** Emphasises a pin without moving the map, for example while its schedule row is hovered or focused. */
  highlighted?: string;
  /** When set, the map frames the pins only when this key changes; otherwise it keeps the user's view. */
  fitKey?: string;
  fitting?: MapFit;
  /** Pan to a selected pin only when it is outside the view, keeping the zoom, instead of centring it. */
  reveal?: boolean;
  /** Shows a button that frames the pins again. */
  refitLabel?: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  // Only the first value matters: it sets where an empty map opens.
  const initialStart = useRef(start);
  const [runtime, setRuntime] = useState<{ map: MapLibre; lib: typeof import("maplibre-gl") }>();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [retry, setRetry] = useState(0);
  const [geo, setGeo] = useState<{ message: string; point?: GeoPoint }>();
  const callback = useRef(onSelect);
  const pick = useRef(onPick);
  const picking = Boolean(onPick);
  const fittedPicker = useRef<MapLibre>(undefined);
  const fit = useRef<() => void>(() => {});
  const fitted = useRef<{ map: MapLibre; key: string }>(undefined);
  const latestFitKey = useRef(fitKey);
  const alive = useRef(true);
  useEffect(() => { callback.current = onSelect; }, [onSelect]);
  useEffect(() => { pick.current = onPick; }, [onPick]);
  useEffect(() => { latestFitKey.current = fitKey; }, [fitKey]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    let cancelled = false;
    let map: MapLibre | undefined;
    const timeout = setTimeout(() => { if (!cancelled) setStatus("failed"); }, 8000);
    void import("maplibre-gl").then((lib) => {
      if (cancelled || !container.current) return;
      lib.setWorkerUrl(`/map-assets/${lib.getVersion()}/maplibre-gl-worker.mjs`);
      map = new lib.Map({ container: container.current, style: styleUrl, center: initialStart.current ?? [137.5, 36.2], zoom: initialStart.current ? 11 : 4.3,
        attributionControl: false, scrollZoom: false, maxZoom: 18 });
      map.addControl(new lib.NavigationControl({ showCompass: false }), "top-right");
      map.on("error", () => { if (!cancelled) setStatus("failed"); });
      // The current zoom is exposed for checks of how a day is framed.
      map.on("moveend", () => { if (map) viewport.current?.setAttribute("data-map-zoom", map.getZoom().toFixed(2)); });
      map.on("load", () => {
        clearTimeout(timeout);
        if (cancelled || !map) return;
        setRuntime({ map, lib });
        setStatus("ready");
      });
    }).catch(() => { clearTimeout(timeout); if (!cancelled) setStatus("failed"); });
    return () => { cancelled = true; clearTimeout(timeout); map?.remove(); };
  }, [retry]);

  const visible = () => (container.current?.clientWidth ?? 0) > 0;
  // A keyed map frames its pins once per key while visible; a hidden map frames them when it is shown.
  const fitForKey = () => {
    const map = runtime?.map;
    const key = latestFitKey.current;
    if (!map || key === undefined || !visible() || (fitted.current?.map === map && fitted.current.key === key)) return;
    fitted.current = { map, key };
    fit.current();
  };

  useEffect(() => {
    if (!runtime) return;
    const { map, lib } = runtime;
    const markers: Marker[] = pins.map(({ id, label, point, number, badge }) => {
      if (picking) {
        const element = document.createElement("span");
        element.className = "kioku-map-location";
        element.setAttribute("aria-label", "선택한 위치");
        return new lib.Marker({ element }).setLngLat(point).addTo(map);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "kioku-map-pin";
      button.dataset.placeId = id;
      button.setAttribute("aria-label", `지도 핀: ${label}`);
      button.textContent = badge ?? String(number);
      if (badge) button.dataset.badge = "true";
      button.addEventListener("click", () => {
        const center = map.project(point);
        // Pin buttons are 44px wide. Offer a choice when their touch targets can overlap.
        const nearby = pins.filter((pin) => center.dist(map.project(pin.point)) < 44);
        callback.current?.(id, nearby);
      });
      return new lib.Marker({ element: button, anchor: "center" }).setLngLat(point).addTo(map);
    });
    fit.current = () => {
      if (picking) {
        if (fittedPicker.current === map) {
          const point = pins[0]?.point;
          if (point && !map.getBounds().contains(point)) map.jumpTo({ center: point, zoom: Math.max(13, map.getZoom()) });
          return;
        }
        fittedPicker.current = map;
      }
      if (pins.length === 1) map.jumpTo({ center: pins[0].point, zoom: fitting.single });
      if (pins.length > 1) {
        const bounds = new lib.LngLatBounds();
        for (const pin of pins) bounds.extend(pin.point);
        map.fitBounds(bounds, { padding: fitting.padding, maxZoom: fitting.max, duration: 0 });
      }
    };
    if (fitKey === undefined) fit.current();
    return () => markers.forEach((marker) => marker.remove());
    // fitKey is read through a ref in fitForKey; the keyed fit runs in its own effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, pins, picking, fitting]);

  useEffect(() => {
    if (fitKey !== undefined) fitForKey();
  });

  useEffect(() => {
    if (!runtime || !picking) return;
    const { map } = runtime;
    const selectPoint = ({ lngLat }: MapMouseEvent) => {
      if (Math.abs(lngLat.lat) <= mapLatitudeLimit) pick.current?.([lngLat.wrap().lng, lngLat.lat]);
    };
    map.on("click", selectPoint);
    return () => { map.off("click", selectPoint); };
  }, [runtime, picking]);

  useEffect(() => {
    if (!runtime || picking) return;
    const { map } = runtime;
    const id = "kioku-visit-route";
    const source = map.getSource<GeoJSONSource>(id);
    if (!source && !route?.length) return;
    const data = { type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: route ?? [] } } as const;
    if (source) source.setData(data);
    else {
      map.addSource(id, { type: "geojson", data });
      map.addLayer({ id, type: "line", source: id, paint: { "line-color": "#31549a", "line-width": 3, "line-dasharray": [2, 2] } });
    }
  }, [runtime, picking, route]);

  useEffect(() => {
    container.current?.querySelectorAll<HTMLButtonElement>("button.kioku-map-pin").forEach((button) =>
      button.toggleAttribute("data-highlighted", button.dataset.placeId === highlighted));
  }, [runtime, pins, highlighted]);

  const active = pins.find((pin) => pin.id === selected);
  const focus = useRef<() => void>(() => {});
  const pendingReveal = useRef<() => void>(undefined);
  useEffect(() => {
    pendingReveal.current?.();
    pendingReveal.current = undefined;
    container.current?.querySelectorAll<HTMLButtonElement>("button.kioku-map-pin").forEach((button) =>
      button.setAttribute("aria-pressed", String(button.dataset.placeId === selected)));
    focus.current = () => {
      if (!runtime || !active || !visible()) return;
      const { map } = runtime;
      if (reveal) {
        // Keep the user's zoom and only bring a pin back into view when it sits outside the visible map.
        const bringIntoView = () => {
          const { x, y } = map.project(active.point);
          const { clientWidth, clientHeight } = map.getContainer();
          const margin = 30;
          if (x < margin || y < margin || x > clientWidth - margin || y > clientHeight - margin) {
            const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            map.easeTo({ center: active.point, duration: still ? 0 : 250 });
          }
        };
        // A drag can still be gliding; check once the map has come to rest so the glide does not cancel the move.
        if (map.isMoving()) {
          map.once("moveend", bringIntoView);
          pendingReveal.current = () => map.off("moveend", bringIntoView);
        } else bringIntoView();
        return;
      }
      // Keep the selected pin clear of the place card: it covers the lower map on phones and the left edge on desktop.
      const narrow = window.matchMedia("(max-width: 839px)").matches;
      const { clientWidth, clientHeight } = map.getContainer();
      const verticalOffset = showLocation ? 0.3 : 0.22;
      map.easeTo({ center: active.point, zoom: Math.max(13, map.getZoom()), duration: 0,
        offset: narrow ? [0, -Math.round(clientHeight * verticalOffset)] : [Math.min(192, Math.round(clientWidth * 0.2)), 0] });
    };
    focus.current();
  }, [runtime, active, pins, selected, showLocation, reveal]);

  // The map can start hidden behind the mobile list view; re-measure and re-frame when it becomes visible.
  useEffect(() => {
    const node = container.current;
    if (!runtime || !node) return;
    let wasHidden = node.clientWidth === 0;
    const observer = new ResizeObserver(() => {
      runtime.map.resize();
      const hidden = node.clientWidth === 0;
      if (wasHidden && !hidden) {
        if (latestFitKey.current === undefined) fit.current();
        else fitForKey();
        focus.current();
      }
      wasHidden = hidden;
    });
    observer.observe(node);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime]);

  const point = geo?.point;
  useEffect(() => {
    if (!runtime || !point) return;
    const element = document.createElement("span");
    element.className = "kioku-map-location";
    element.setAttribute("aria-label", "내 위치");
    const marker = new runtime.lib.Marker({ element }).setLngLat(point).addTo(runtime.map);
    runtime.map.jumpTo({ center: point, zoom: 13 });
    return () => { marker.remove(); };
  }, [point, runtime]);

  function locate() {
    if (!navigator.geolocation) {
      setGeo({ message: "이 브라우저에서는 현재 위치를 사용할 수 없어요. 저장된 장소를 계속 볼 수 있어요." });
      return;
    }
    setGeo({ message: "현재 위치를 확인하는 중이에요." });
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        if (!alive.current) return;
        setGeo(Math.abs(coords.latitude) <= mapLatitudeLimit
          ? { message: "현재 위치를 지도에 표시했어요.", point: [coords.longitude, coords.latitude] }
          : { message: "현재 위치가 지도 표시 범위 밖이에요." });
      },
      ({ code }) => { if (alive.current) setGeo({ message: code === 1
        ? "위치 권한이 허용되지 않았어요. 저장된 장소는 계속 볼 수 있어요."
        : "현재 위치를 확인하지 못했어요. 저장된 장소는 계속 볼 수 있어요." }); },
      { enableHighAccuracy: false, timeout: 7000, maximumAge: 0 },
    );
  }

  const locateButton = <button type="button" className="place-map-locate" disabled={status !== "ready" || geo?.message === "현재 위치를 확인하는 중이에요."}
    onClick={locate}><LocateFixed size={17} aria-hidden />내 위치</button>;
  return <section id={picking ? undefined : "trip-place-map"} className={picking ? "place-map place-point-picker" : "place-map"} aria-label={picking ? "위치 선택 지도" : "장소 지도"}>
    <div className="place-map-footer">
      <p className="plan-meta">지도 <a href="https://openfreemap.org/" target="_blank" rel="noreferrer">OpenFreeMap</a>
        {" · "}<a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">© OpenMapTiles</a>
        {" · "}<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap</a></p>
      {refitLabel ? <div className="place-map-actions">
        <button type="button" className="place-map-locate" disabled={status !== "ready" || !pins.length}
          onClick={() => fit.current()}><Maximize size={16} aria-hidden />{refitLabel}</button>
        {showLocation && locateButton}
      </div> : showLocation && locateButton}
    </div>
    <div ref={viewport} className="place-map-viewport" data-map-state={status}>
      <div ref={container} className="place-map-canvas" aria-label="일본 지도" />
      {geo && <p className="place-map-toast" role="status">{geo.message}</p>}
      {status === "loading" && <p className="place-map-overlay notice" role="status">지도를 불러오는 중이에요.</p>}
      {status === "failed" && <div className="place-map-overlay notice notice-error" role="alert">
        <p>{picking ? "지도를 불러오지 못했어요. 아래 입력란에 위도와 경도를 직접 입력할 수 있어요." : "지도를 불러오지 못했어요. 저장된 장소 목록에서 주소와 길찾기를 사용할 수 있어요."}</p>
        <button type="button" className="quiet-link" onClick={() => { setRuntime(undefined); setStatus("loading"); setRetry((value) => value + 1); }}>지도 다시 불러오기</button>
      </div>}
    </div>
  </section>;
}
