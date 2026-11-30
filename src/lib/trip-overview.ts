type Place = { id: string; address: string | null; address_ja: string | null };
type Entry = { title: string; kind: string; place_id: string | null };

const prefecture = /^(?:北海道|東京都|京都府|大阪府|[^\s都道府県]{1,4}県)/;

/**
 * The city named in an address, when one is written out: "홋카이도 오타루시 이나호 2" → "오타루",
 * "北海道札幌市中央区大通西" → "札幌". Addresses without a city return null rather than a guess.
 */
export function regionOf(address: string | null | undefined): string | null {
  const text = address?.normalize("NFKC").trim();
  if (!text) return null;
  const korean = text.split(/\s+/).find((token) => /^[가-힣]{2,}시$/.test(token));
  if (korean) return korean.slice(0, -1);
  const japanese = text.replace(prefecture, "").match(/^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{1,6}?)[市町村]/u);
  return japanese ? japanese[1] : null;
}

/**
 * Up to two regions for a day, most visited first. Korean names win over Japanese ones so a day never shows the
 * same city twice in two scripts (오타루 · 小樽).
 */
export function dayRegions(entries: Entry[], places: ReadonlyMap<string, Place>) {
  const korean = new Map<string, number>();
  const japanese = new Map<string, number>();
  for (const { place_id } of entries) {
    const place = place_id ? places.get(place_id) : undefined;
    if (!place) continue;
    const fromKorean = regionOf(place.address);
    const tally = fromKorean ? korean : japanese;
    const region = fromKorean ?? regionOf(place.address_ja);
    if (region) tally.set(region, (tally.get(region) ?? 0) + 1);
  }
  const pick = korean.size ? korean : japanese;
  // Map keeps first-visit order, and the sort is stable, so equal counts stay in visit order.
  return [...pick].sort((first, second) => second[1] - first[1]).slice(0, 2).map(([region]) => region);
}

/** A day at a glance: its main stops (not moves), its moves and where it happens. Entries must be sorted. */
export function daySummary(entries: Entry[], places: ReadonlyMap<string, Place>) {
  return {
    highlights: entries.filter(({ kind }) => kind !== "MOVE").slice(0, 3).map(({ title }) => title),
    moves: entries.filter(({ kind }) => kind === "MOVE").slice(0, 2).map(({ title }) => title),
    regions: dayRegions(entries, places),
    count: entries.length,
  };
}
