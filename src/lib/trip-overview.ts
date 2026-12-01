type Place = { id: string; address: string | null; address_ja: string | null };
type Entry = { title: string; kind: string; place_id: string | null };

const kana = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー";
const prefecture = /^(?:北海道|東京都|京都府|大阪府|[^\s都道府県]{1,4}県)/;
const district = new RegExp(`^[${kana}]{1,4}郡`, "u");
const cityStart = new RegExp(`^([${kana}]{1,5}?)([市町村])`, "u");
const ward = new RegExp(`^[${kana}]{1,4}区`, "u");
const postcode = /^〒?\d{3}-?\d{4}$/;

/** Address parts: Japanese order ("北海道 小樽市 稲穂") or search results' comma order ("稲穂, 小樽市, 047-0032, 日本"). */
function parts(address: string | null | undefined) {
  return address?.normalize("NFKC").split(/[\s,、]+/).filter(Boolean) ?? [];
}

/** "홋카이도 오타루시 이나호 2" → "오타루". Street names ending in 니시 (西) or 히가시 (東) are not cities. */
export function koreanCity(address: string | null | undefined) {
  const city = parts(address).find((part) => /^[가-힣]{2,}시$/.test(part) && !/(니시|히가시)$/.test(part));
  return city ? city.slice(0, -1) : null;
}

/**
 * "北海道小樽市稲穂2丁目" or "三角市場, 稲穂3丁目, 小樽市, 047-0032, 日本" → "小樽". A name followed by 市町村 counts only
 * when the address shows it is a city: a prefecture or 郡 before it, a ward or street number after it, or a postcode,
 * prefecture or the country as the next part. So a market named "三角市場" or Tokyo's "千代田区有楽町" is not a city.
 */
export function japaneseCity(address: string | null | undefined) {
  const list = parts(address);
  const boundary = (part: string) => postcode.test(part) || part === "日本" || prefecture.test(part) && part.replace(prefecture, "") === "";
  for (const [index, part] of list.entries()) {
    const previous = list[index - 1];
    let rest = part;
    let anchored = !!previous && (prefecture.test(previous) && previous.replace(prefecture, "") === "" || district.test(previous) && previous.replace(district, "") === "");
    for (const prefix of [prefecture, district]) {
      const found = rest.match(prefix);
      if (found) [rest, anchored] = [rest.slice(found[0].length), true];
    }
    const city = rest.match(cityStart);
    if (!city) continue;
    let [name, after] = [city[1], rest.slice(city[0].length)];
    // 四日市市, 野々市市 and 余市町 carry 市 in the name itself.
    if (/^[市町村]/.test(after)) [name, after] = [name + city[2], after.slice(1)];
    if (/[区郡都道府県]/.test(name)) continue;
    const next = list[index + 1];
    if (anchored || /\d/.test(after) || ward.test(after) || after === "" && (next === undefined || boundary(next))) return name;
  }
  return null;
}

/** The city named in an address, in whichever script it is written. Addresses without a city return null rather than a guess. */
export function regionOf(address: string | null | undefined): string | null {
  return koreanCity(address) ?? japaneseCity(address);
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
    // A place found by a Japanese search keeps a Japanese address in `address` too, so each script is read on its own.
    const fromKorean = koreanCity(place.address);
    const tally = fromKorean ? korean : japanese;
    const region = fromKorean ?? japaneseCity(place.address_ja) ?? japaneseCity(place.address);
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
