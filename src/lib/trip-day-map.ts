import { directionsUrl } from "./trip-places.ts";

/** Web Mercator cannot draw points beyond this latitude. */
export const mapLatitudeLimit = 85.051129;

export type GeoPoint = [number, number];
type Visit = { id: string; place_id: string | null };
type Place = { id: string; name: string; latitude: number | null; longitude: number | null; address: string | null; address_ja: string | null };

export type DayStop = { scheduleId: string; placeId: string; number: number; name: string; located: boolean; directions: string | null };
export type DayPin = { id: string; label: string; point: GeoPoint; number: number; badge?: string };

export function mapPoint({ latitude, longitude }: Pick<Place, "latitude" | "longitude">): GeoPoint | null {
  return latitude !== null && longitude !== null && Number.isFinite(latitude) && Number.isFinite(longitude)
    && Math.abs(latitude) <= mapLatitudeLimit && Math.abs(longitude) <= 180 ? [longitude, latitude] : null;
}

/** Visit numbers count the place-linked schedules of a day in their sorted order, so the list and the map agree. */
export function firstVisitNumbers(ordered: Visit[]) {
  const numbers = new Map<string, number>();
  let number = 0;
  for (const { place_id } of ordered) {
    if (!place_id) continue;
    number++;
    if (!numbers.has(place_id)) numbers.set(place_id, number);
  }
  return numbers;
}

/**
 * Dashed segments between consecutive visits. A visit without a pin breaks the line rather than joining across it,
 * because the line shows the order of known positions, not a route.
 */
export function visitOrderRoute(visits: { placeId: string; number: number }[], points: ReadonlyMap<string, GeoPoint>) {
  return visits.flatMap(({ placeId, number }, index) => {
    const next = visits[index + 1];
    const from = points.get(placeId);
    const to = next && points.get(next.placeId);
    return from && to && next.number === number + 1 && placeId !== next.placeId ? [[from, to]] : [];
  });
}

/** Stops, pins and the visit-order line for one day of already sorted schedules. */
export function dayMapPlan(ordered: Visit[], places: Place[]) {
  const placeById = new Map(places.map((place) => [place.id, place]));
  const stops: DayStop[] = [];
  for (const { id, place_id } of ordered) {
    const place = place_id ? placeById.get(place_id) : undefined;
    if (!place) continue;
    stops.push({ scheduleId: id, placeId: place.id, number: stops.length + 1, name: place.name, located: mapPoint(place) !== null,
      directions: directionsUrl({ latitude: place.latitude, longitude: place.longitude, address_text: place.address, address_ja: place.address_ja }) });
  }
  const pins: DayPin[] = [];
  const points = new Map<string, GeoPoint>();
  for (const stop of stops) {
    const point = mapPoint(placeById.get(stop.placeId)!);
    if (!point || points.has(stop.placeId)) continue;
    points.set(stop.placeId, point);
    const numbers = stops.filter(({ placeId }) => placeId === stop.placeId).map(({ number }) => number);
    pins.push({ id: stop.placeId, label: stop.name, point, number: numbers[0],
      ...(numbers.length > 1 && { badge: numbers.length > 2 ? `${numbers[0]}+` : numbers.join("·") }) });
  }
  return { stops, pins, route: visitOrderRoute(stops, points) };
}
