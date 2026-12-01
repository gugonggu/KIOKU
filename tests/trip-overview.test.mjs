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

test("regions read search-style addresses without mistaking streets, markets or wards for cities", () => {
  // Comma-separated, smallest part first, as place search results are formatted.
  assert.equal(regionOf("삿포로 TV 타워, 오도리니시 1초메, 주오구, 삿포로시, 060-0042, 일본"), "삿포로");
  assert.equal(regionOf("さっぽろテレビ塔, 大通西1丁目, 中央区, 札幌市, 060-0042, 日本"), "札幌");
  assert.equal(regionOf("三角市場, 稲穂3丁目, 小樽市, 047-0032, 日本"), "小樽");
  assert.equal(regionOf("函館朝市, 若松町, 函館市, 040-0063, 日本"), "函館");
  // Street names ending in 니시 (西) or 히가시 (東) are not cities.
  assert.equal(regionOf("오도리니시 1초메, 주오구"), null);
  assert.equal(regionOf("오도리히가시 2, 주오구"), null);
  // A postcode or country before the prefecture.
  assert.equal(regionOf("〒047-0032 北海道小樽市稲穂2丁目"), "小樽");
  assert.equal(regionOf("日本、〒047-0032 北海道小樽市稲穂2丁目"), "小樽");
  // Districts (郡) and city names that themselves contain 市.
  assert.equal(regionOf("北海道虻田郡ニセコ町"), "ニセコ");
  assert.equal(regionOf("北海道余市郡余市町黒川町"), "余市");
  assert.equal(regionOf("北海道 余市郡 余市町 黒川町"), "余市");
  assert.equal(regionOf("三重県四日市市"), "四日市");
  assert.equal(regionOf("石川県野々市市"), "野々市");
  // Without a prefecture, a city still needs an address after it.
  assert.equal(regionOf("小樽市稲穂2丁目"), "小樽");
  assert.equal(regionOf("札幌市中央区大通西"), "札幌");
  assert.equal(regionOf("二条市場"), null);
  // Tokyo's special wards are not 市町村, and a neighbourhood ending in 町 is not a city.
  assert.equal(regionOf("東京都千代田区有楽町1丁目"), null);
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

test("a Japanese address in the main address field still counts as Japanese", () => {
  // A place found by a Japanese search keeps its Japanese address in both fields.
  const mixed = new Map([
    ["station", { id: "station", address: "홋카이도 오타루시 이나호 2", address_ja: null }],
    ["canal", { id: "canal", address: "北海道小樽市港町", address_ja: "北海道小樽市港町" }],
    ["museum", { id: "museum", address: "北海道小樽市住吉町4-1", address_ja: null }],
  ]);
  const entries = ["station", "canal", "museum"].map((place_id) => ({ title: "", kind: "PLACE", place_id }));
  assert.deepEqual(dayRegions(entries, mixed), ["오타루"]);
  assert.deepEqual(dayRegions(entries.slice(1), mixed), ["小樽"]);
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
