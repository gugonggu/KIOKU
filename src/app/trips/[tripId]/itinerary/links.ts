export type ItineraryMode = "add" | "copy" | "edit" | "move" | "restore" | "delete" | "place";

export function itineraryHref(tripId: string, date: string | null, mode?: ItineraryMode, id?: string, candidates = false) {
  const query = new URLSearchParams();
  if (date) query.set("date", date);
  if (mode) query.set("mode", mode);
  if (id) query.set("id", id);
  if (candidates) query.set("view", "candidates");
  const search = query.toString();
  return `/trips/${tripId}/itinerary${search ? `?${search}` : ""}`;
}

export function itineraryEntryHref(tripId: string, entry: { id: string; local_date: string | null }, selectedDate: string | null) {
  return `${itineraryHref(tripId, entry.local_date ?? selectedDate, undefined, undefined, !entry.local_date)}#schedule-${entry.id}`;
}

/** The day view with one schedule selected and scrolled into view, for example after its place was edited. */
export function itinerarySelectedHref(tripId: string, date: string, scheduleId: string) {
  return `${itineraryHref(tripId, date)}&selected=${scheduleId}#schedule-${scheduleId}`;
}

/** Opens the linked place's editor over the day view; saving returns to the same date and schedule. */
export function itineraryPlaceHref(tripId: string, date: string, scheduleId: string, placeId: string) {
  return `${itineraryHref(tripId, date, "place", scheduleId)}&place=${placeId}`;
}
