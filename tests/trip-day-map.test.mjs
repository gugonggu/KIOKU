import assert from "node:assert/strict";
import test from "node:test";
import { dayMapPlan, firstVisitNumbers, mapPoint, visitOrderRoute } from "../src/lib/trip-day-map.ts";

const place = (id, latitude = null, longitude = null, address = null) => ({ id, name: id, latitude, longitude, address, address_ja: null });

test("an Otaru-shaped day numbers seven linked stops and pins only the three located places", () => {
  const schedule = [
    { id: "s1", place_id: "station" }, { id: "s2", place_id: "market" }, { id: "s3", place_id: "street" },
    { id: "s4", place_id: "glass" }, { id: "s5", place_id: "orgel" }, { id: "s6", place_id: "dessert" },
    { id: "s7", place_id: "canal" }, { id: "s8", place_id: null },
  ];
  const places = [place("station", null, null, "北海道小樽市稲穂2丁目"), place("market", 43.19768, 140.99446), place("street"), place("glass"),
    place("orgel", 43.19237, 141.00466), place("dessert"), place("canal", 43.19983, 141.00214)];
  const { stops, pins, route } = dayMapPlan(schedule, places);
  assert.deepEqual(stops.map(({ scheduleId, number, located }) => [scheduleId, number, located]), [
    ["s1", 1, false], ["s2", 2, true], ["s3", 3, false], ["s4", 4, false], ["s5", 5, true], ["s6", 6, false], ["s7", 7, true],
  ]);
  assert.deepEqual(pins.map(({ id, number }) => [id, number]), [["market", 2], ["orgel", 5], ["canal", 7]]);
  assert.deepEqual(pins[0].point, [140.99446, 43.19768]);
  // Unlocated stops in between break the visit-order line instead of joining across them.
  assert.deepEqual(route, []);
  assert.match(stops[0].directions, /destination=%E5%8C%97/);
  assert.equal(stops[2].directions, null);
  assert.match(stops[1].directions, /destination=43\.19768%2C140\.99446/);
});

test("consecutive located visits draw the order line and a repeated place shows every visit number", () => {
  const schedule = [{ id: "a", place_id: "park" }, { id: "b", place_id: "tower" }, { id: "c", place_id: "park" }];
  const { pins, route, stops } = dayMapPlan(schedule, [place("park", 43.06, 141.35), place("tower", 43.061, 141.356)]);
  assert.deepEqual(stops.map(({ number }) => number), [1, 2, 3]);
  assert.deepEqual(pins.map(({ id, number, badge }) => [id, number, badge]), [["park", 1, "1·3"], ["tower", 2, undefined]]);
  assert.deepEqual(route, [[[141.35, 43.06], [141.356, 43.061]], [[141.356, 43.061], [141.35, 43.06]]]);
  const many = dayMapPlan([{ id: "1", place_id: "park" }, { id: "2", place_id: "park" }, { id: "3", place_id: "park" }], [place("park", 43, 141)]);
  assert.equal(many.pins[0].badge, "1+");
  assert.deepEqual(many.route, []);
});

test("days without linked or located places return no pins", () => {
  assert.deepEqual(dayMapPlan([{ id: "a", place_id: null }], []).pins, []);
  assert.deepEqual(dayMapPlan([{ id: "a", place_id: "x" }], [place("x")]).pins, []);
  assert.deepEqual(dayMapPlan([{ id: "a", place_id: "deleted" }], []).stops, []);
  assert.equal(mapPoint({ latitude: 89, longitude: 10 }), null);
  assert.deepEqual(mapPoint({ latitude: 0, longitude: 0 }), [0, 0]);
});

test("the places map keeps its numbering and line rule through the shared helpers", () => {
  const numbers = firstVisitNumbers([{ id: "1", place_id: "a" }, { id: "2", place_id: null }, { id: "3", place_id: "b" }, { id: "4", place_id: "a" }]);
  assert.deepEqual([...numbers], [["a", 1], ["b", 2]]);
  const points = new Map([["a", [1, 1]], ["b", [2, 2]], ["c", [3, 3]]]);
  assert.deepEqual(visitOrderRoute([{ placeId: "a", number: 1 }, { placeId: "b", number: 2 }, { placeId: "c", number: 4 }], points), [[[1, 1], [2, 2]]]);
});
