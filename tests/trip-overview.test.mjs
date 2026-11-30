import assert from "node:assert/strict";
import test from "node:test";
import { dayRegions, daySummary, regionOf } from "../src/lib/trip-overview.ts";

test("regions come only from cities written in an address", () => {
  assert.equal(regionOf("홋카이도 오타루시 이나호 2"), "오타루");
  assert.equal(regionOf("홋카이도 삿포로시 주오구 오도리니시 1"), "삿포로");
  assert.equal(regionOf("北海道札幌市中央区大通西"), "札幌");
  assert.equal(regionOf("北海道小樽市稲穂3丁目10-16"), "小樽");
  assert.equal(regionOf("大阪府大阪市中央区道頓堀"), "大阪");
  assert.equal(regionOf("홋카이도"), null);
  assert.equal(regionOf("北海道"), null);
  assert.equal(regionOf(null), null);
  assert.equal(regionOf("Sapporo Station"), null);
});

const places = new Map([
  ["station", { id: "station", address: "홋카이도 오타루시 이나호 2", address_ja: "北海道小樽市稲穂2丁目" }],
  ["street", { id: "street", address: null, address_ja: "北海道小樽市堺町" }],
  ["canal", { id: "canal", address: "홋카이도 오타루시 미나토마치", address_ja: "北海道小樽市港町" }],
  ["park", { id: "park", address: null, address_ja: "北海道札幌市中央区大通西" }],
  ["tower", { id: "tower", address: null, address_ja: "北海道札幌市中央区大通西1" }],
  ["unknown", { id: "unknown", address: null, address_ja: null }],
]);

test("a day shows Korean city names first and never the same city in two scripts", () => {
  const otaru = [{ place_id: "station" }, { place_id: "street" }, { place_id: "canal" }, { place_id: "unknown" }, { place_id: null }];
  assert.deepEqual(dayRegions(otaru.map((entry) => ({ title: "", kind: "PLACE", ...entry })), places), ["오타루"]);
  const sapporo = [{ place_id: "park" }, { place_id: "tower" }];
  assert.deepEqual(dayRegions(sapporo.map((entry) => ({ title: "", kind: "PLACE", ...entry })), places), ["札幌"]);
  assert.deepEqual(dayRegions([{ title: "", kind: "PLACE", place_id: "unknown" }], places), []);
});

test("a day summary lists main stops and moves separately", () => {
  const summary = daySummary([
    { title: "오타루역 도착", kind: "MOVE", place_id: "station" },
    { title: "삼각시장", kind: "PLACE", place_id: "station" },
    { title: "사카이마치", kind: "PLACE", place_id: "street" },
    { title: "유리 공방", kind: "PLACE", place_id: null },
    { title: "운하", kind: "PLACE", place_id: "canal" },
    { title: "삿포로로 돌아가기", kind: "MOVE", place_id: null },
  ], places);
  assert.deepEqual(summary, {
    highlights: ["삼각시장", "사카이마치", "유리 공방"], moves: ["오타루역 도착", "삿포로로 돌아가기"], regions: ["오타루"], count: 6,
  });
});
