import { ArrowLeft, ChevronRight, Footprints, MapPin } from "lucide-react";
import Link from "next/link";
import { dateLabel, type Trip } from "@/lib/trip-details";
import { dayMapPlan } from "@/lib/trip-day-map";
import { daySummary } from "@/lib/trip-overview";
import { outsideTrip, shiftDay, sortSchedule } from "@/lib/trip-plan";
import type { PlanSchedule } from "@/lib/trip-plan-data";
import type { BookingSummary } from "@/lib/trip-booking-data";
import type { VisitStatus } from "@/lib/trip-memory";
import { dayNumber, timeLabel } from "../editorial";
import { mapHref } from "../map/links";
import { DayMapPanel, DayMapProvider } from "./day-map";
import { DayStrip } from "./day-strip";
import { itineraryHref } from "./links";
import { ScheduleList } from "./schedule-list";

type Place = { id: string; name: string; address: string | null; address_ja: string | null; latitude: number | null; longitude: number | null };

const shortDay = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", weekday: "short", timeZone: "Asia/Tokyo" });

/** Every date from the trip's start to its end, or the dated schedules' own dates when the trip has no period. */
function tripDates(trip: Pick<Trip, "start_date" | "end_date">, dated: ReadonlyMap<string, PlanSchedule[]>) {
  if (!trip.start_date || !trip.end_date) return [...dated.keys()].sort();
  const days = [trip.start_date];
  while (days.length < 60 && days.at(-1)! < trip.end_date) days.push(shiftDay(days.at(-1)!, 1)!);
  return days;
}

export function TripOverview({ trip, schedule, places, bookings, visits, contextDate, selected }: {
  trip: Trip; schedule: PlanSchedule[]; places: Place[]; bookings: BookingSummary[]; visits: Record<string, VisitStatus> | null;
  /** The itinerary date the page was opened with, kept for the "back to all days" link. */
  contextDate: string | null;
  /** The day opened from the overview, or null for the all-days summary. */
  selected: string | null;
}) {
  const dated = Map.groupBy(schedule.filter((row) => row.local_date !== null), (row) => row.local_date!);
  const undated = schedule.filter((row) => row.local_date === null).length;
  const placeById = new Map(places.map((place) => [place.id, place]));
  const days = tripDates(trip, dated);
  const day = selected && days.includes(selected) ? selected : null;
  const outside = [...dated].filter(([date]) => !days.includes(date)).sort(([first], [second]) => first.localeCompare(second));
  const allHref = itineraryHref(trip.id, day ?? contextDate) + (day ?? contextDate ? "&" : "?") + "view=all";
  const dayHref = (date: string) => `${itineraryHref(trip.id, date)}&view=all&day=${date}`;

  const card = (date: string) => {
    const rows = sortSchedule(dated.get(date) ?? []);
    const summary = daySummary(rows, placeById);
    const pins = dayMapPlan(rows, places).pins.length;
    const inTrip = !!trip.start_date && !outsideTrip(trip, date);
    return <Link key={date} className="overview-day" href={dayHref(date)} aria-current={date === day ? "date" : undefined}
      aria-label={`${inTrip ? `Day ${dayNumber(trip.start_date!, date)} · ` : ""}${dateLabel(date)}`} data-overview-day={date}>
      <span className="overview-day-head">
        {inTrip && <strong>Day {dayNumber(trip.start_date!, date)}</strong>}
        <time dateTime={date}>{shortDay.format(new Date(date))}</time>
      </span>
      {summary.regions.length > 0 && <span className="overview-region"><MapPin size={13} aria-hidden />{summary.regions.join(" · ")}</span>}
      <span className="overview-day-body">
        {summary.highlights.length ? <span className="overview-highlights">{summary.highlights.map((title, index) =>
          <span key={index}>{title}</span>)}</span> : !summary.moves.length && <span className="plan-meta">일정 없음</span>}
        {summary.moves.length > 0 && <span className="overview-moves"><Footprints size={13} aria-hidden />
          <span>{summary.moves.join(" → ")}</span></span>}
      </span>
      <span className="day-summary">일정 {summary.count}개{pins ? ` · 지도 핀 ${pins}곳` : ""}</span>
    </Link>;
  };

  if (!day) return <section className="itinerary-overview" aria-labelledby="itinerary-contents-heading">
    <div className="overview-heading">
      <h2 id="itinerary-contents-heading">전체 일정</h2>
      <p className="plan-meta">날짜를 누르면 그날 일정과 지도를 함께 볼 수 있어요.</p>
    </div>
    {days.length ? <div className="overview-days" role="list" aria-label="날짜별 요약">
      {days.map((date) => <div role="listitem" key={date}>{card(date)}</div>)}
    </div> : <p className="plan-empty">날짜가 정해진 일정이 없어요.</p>}
    {outside.length > 0 && <section className="overview-outside" aria-labelledby="overview-outside-heading">
      <h3 id="overview-outside-heading">여행 기간 밖 일정</h3>
      {outside.map(([date, rows]) => <div className="itinerary-contents-day" key={date}>
        <h4>{dateLabel(date)}</h4>
        <ul>{sortSchedule(rows).map((row) => <li key={row.id}><span>{timeLabel(row)}</span><strong>{row.title}</strong></li>)}</ul>
      </div>)}
    </section>}
    <Link className="quiet-link" href={itineraryHref(trip.id, contextDate, undefined, undefined, true)}>후보함 {undated}개<ChevronRight size={16} aria-hidden /></Link>
  </section>;

  const rows = sortSchedule(dated.get(day) ?? []);
  const plan = dayMapPlan(rows, places);
  const summary = daySummary(rows, placeById);
  const inTrip = !!trip.start_date && !outsideTrip(trip, day);
  return <section className="itinerary-overview" aria-labelledby="itinerary-contents-heading" data-overview-selected={day}>
    <div className="overview-heading">
      <h2 id="itinerary-contents-heading">전체 일정</h2>
      <Link className="quiet-link overview-back" href={allHref}><ArrowLeft size={16} aria-hidden />전체 보기</Link>
    </div>
    <DayStrip selected={day} label="전체 일정 날짜">{days.map(card)}</DayStrip>
    <DayMapProvider date={day} stops={plan.stops}>
      <div className="overview-detail">
        <DayMapPanel date={day} pins={plan.pins} route={plan.route} linked={plan.stops.length}
          unlocated={plan.stops.filter(({ located }) => !located).length} scheduled={rows.length}
          placesHref={mapHref(trip.id, { date: day, filter: "date" })} />
        <section className="plan-section editorial-timeline-column" aria-labelledby="overview-day-title">
          <div className="editorial-timeline-heading">
            <div>
              <h3 id="overview-day-title">{inTrip ? `Day ${dayNumber(trip.start_date!, day)} · ` : ""}{dateLabel(day)}</h3>
              <p className="plan-meta">일정 {rows.length}개{summary.regions.length ? ` · ${summary.regions.join(" · ")}` : ""} · 일본 현지 시간</p>
            </div>
            <Link className="quiet-link" href={itineraryHref(trip.id, day)}>날짜별 일정에서 편집<ChevronRight size={15} aria-hidden /></Link>
          </div>
          {rows.length ? <ScheduleList key={day} items={rows} tripId={trip.id} date={day} places={places} bookings={bookings} visits={visits} dayMap />
            : <p className="plan-empty">이 날짜에 등록된 일정이 없어요.</p>}
        </section>
      </div>
    </DayMapProvider>
  </section>;
}
