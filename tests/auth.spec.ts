import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { chromium, expect, test } from "@playwright/test";
import { japanDate } from "../src/lib/trip-details";
import { shiftDay } from "../src/lib/trip-plan";
import { issueShareToken, readShareToken } from "../src/lib/trip-share-token";
import { e2eHost, e2ePorts, e2eUrls } from "./support/e2e-ports";
import { handlePlanRequest } from "./support/plan-provider";
import { asUser, createTripsDatabase, ownerA, ownerB } from "./support/trips-db.mjs";

const { configured: appUrl, provider: providerUrl } = e2eUrls;
const testEmail = "traveler@example.test";
let provider: Server;
let releaseEmailRequest: (() => void) | undefined;
let database: Awaited<ReturnType<typeof createTripsDatabase>>;
let failNextTripRead = false;
let pkceChallenge: string | undefined;
let googleSignupDisabled = true;
let googleChallenge: string | undefined;
let refreshedGoogleSession = false;
let sharedReadFailure: "rpc" | "connection" | undefined;
let sharedReads = 0;
let legacyLedgerRequests = 0;

test.beforeAll(async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  // A restarted worker has a new signing key while the app's JWKS cache may still be warm.
  const kid = randomUUID();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issuedTokens = new Map<string, string>();
  const savedWithLostReply = new Set<string>();
  const failedItinerarySaves = new Set<string>();
  database = await createTripsDatabase();

  provider = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", providerUrl);
    if (/\/rest\/v1\/(?:trip_budgets|trip_expenses|rpc\/save_trip_budget)$/.test(url.pathname)) legacyLedgerRequests++;
    const send = (status: number, payload: object | boolean | string | null) => {
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    };
    const readJson = async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString());
    };
    const sendSession = (user: { id: string; email: string }, google = false, expired = false) => {
      const payload = encode({
        sub: user.id, aud: "authenticated", role: "authenticated", aal: "aal1",
        exp: Math.floor(Date.now() / 1000) + (expired ? -10 : 3600), iss: `${providerUrl}/auth/v1`,
      });
      const unsigned = `${encode({ alg: "ES256", kid })}.${payload}`;
      const signature = sign("sha256", Buffer.from(unsigned), { key: privateKey, dsaEncoding: "ieee-p1363" });
      const accessToken = `${unsigned}.${signature.toString("base64url")}`;
      issuedTokens.set(accessToken, user.id);
      return send(200, {
        access_token: accessToken,
        refresh_token: google ? "fixture-google-refresh" : "fixture-refresh",
        expires_in: expired ? 1 : 3600, token_type: "bearer", user,
      });
    };

    if (url.pathname === "/auth/v1/settings") {
      return send(200, { disable_signup: googleSignupDisabled, external: { google: true } });
    }

    if (url.pathname === "/auth/v1/authorize") {
      const callback = url.searchParams.get("redirect_to");
      const challenge = url.searchParams.get("code_challenge");
      if (url.searchParams.get("provider") !== "google" || callback !== `${appUrl}/auth/confirm?flow=google` ||
          url.searchParams.get("code_challenge_method")?.toLowerCase() !== "s256" || !challenge) {
        return send(400, { message: "fixture OAuth arguments did not match" });
      }
      googleChallenge = challenge;
      return response.writeHead(302, { Location: `${callback}&code=fixture-google-code&next=https://example.test` }).end();
    }

    if (request.method === "POST" && url.pathname === "/auth/v1/otp") {
      const { email, create_user, code_challenge, code_challenge_method } = await readJson();
      if (email === "busy@example.test") {
        return send(429, { code: "over_email_send_rate_limit", message: "fixture rate limit" });
      }
      if (create_user !== false || url.searchParams.get("redirect_to") !== `${appUrl}/auth/confirm`) {
        return send(400, { code: "unexpected_request", message: "fixture argument mismatch" });
      }
      if (email === "wait@example.test") {
        await new Promise<void>((resolve) => {
          releaseEmailRequest = resolve;
        });
      } else if (email === "pkce@example.test" && code_challenge && code_challenge_method === "s256") {
        pkceChallenge = code_challenge;
      } else if (email !== testEmail) {
        return send(400, { code: "unexpected_request", message: "fixture address mismatch" });
      }
      return send(200, {});
    }

    if (request.method === "POST" && url.pathname === "/auth/v1/verify") {
      const { token_hash, type } = await readJson();
      if (!["local-fixture-link", "local-fixture-second"].includes(token_hash) || type !== "email") {
        return send(403, { code: "otp_expired", message: "fixture expired link" });
      }
      const user = token_hash === "local-fixture-link"
        ? { id: ownerA, email: testEmail }
        : { id: ownerB, email: "second@example.test" };
      return sendSession(user);
    }

    if (request.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
      const { auth_code, code_verifier } = await readJson();
      const challenge = typeof code_verifier === "string" && createHash("sha256").update(code_verifier).digest("base64url");
      if (auth_code === "fixture-google-code" && googleChallenge && challenge === googleChallenge) {
        googleChallenge = undefined;
        return sendSession({ id: ownerA, email: testEmail }, true, true);
      }
      if (auth_code !== "fixture-issued-code" || !pkceChallenge || challenge !== pkceChallenge) {
        return send(400, { code: "bad_code_verifier", message: "fixture invalid or consumed code" });
      }
      pkceChallenge = undefined;
      return sendSession({ id: ownerA, email: "pkce@example.test" });
    }

    if (request.method === "POST" && url.pathname === "/auth/v1/token" &&
        url.searchParams.get("grant_type") === "refresh_token") {
      if ((await readJson()).refresh_token !== "fixture-google-refresh") return send(400, { message: "invalid fixture refresh" });
      refreshedGoogleSession = true;
      return sendSession({ id: ownerA, email: testEmail }, true);
    }

    if (url.pathname === "/auth/v1/.well-known/jwks.json") {
      return send(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] });
    }

    if (request.method === "POST" && url.pathname === "/auth/v1/logout" && url.searchParams.get("scope") === "local") {
      return response.writeHead(204).end();
    }

    if (url.pathname === "/rest/v1/trips") {
      const userId = issuedTokens.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!userId) return send(401, { message: "fixture session required" });
      const filters = ["owner_id", "id", "content_version"].map((key) => url.searchParams.get(key)?.match(/^eq\.(.+)$/)?.[1] ?? null);
      const [owner, id, version] = filters;
      if (request.method !== "POST" && (owner !== userId || (request.method !== "GET" && (!id || !version)))) {
        return send(400, { message: "fixture owner or revision filter missing" });
      }
      const where = "where owner_id = $1 and ($2::uuid is null or id = $2) and ($3::integer is null or content_version = $3)";
      try {
        if (request.method === "GET") {
          if (failNextTripRead) {
            failNextTripRead = false;
            return send(400, { message: "fixture data unavailable" });
          }
          const result = await asUser(database, userId, (tx) => tx.query(
            `select id, title, destination_label, start_date::text, end_date::text, traveler_count, content_version, cover_theme, created_at
             from public.trips ${where} order by created_at desc, id`, filters,
          ));
          return send(200, result.rows);
        }
        if (request.method === "POST" || request.method === "PATCH") {
          const body = await readJson();
          const fields = [body.title, body.destination_label, body.start_date, body.end_date, body.traveler_count];
          if (request.method === "POST") {
            if (url.searchParams.get("on_conflict") !== "id" || !request.headers.prefer?.includes("resolution=ignore-duplicates")) {
              return send(400, { message: "fixture idempotency preference missing" });
            }
            await asUser(database, userId, (tx) => tx.query(
              "insert into public.trips (id, title, destination_label, start_date, end_date, traveler_count) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing",
              [body.id, ...fields],
            ));
            if (["저장 응답 재시도", "내용을 바꾼 재시도"].includes(body.title) && !savedWithLostReply.has(body.id)) {
              savedWithLostReply.add(body.id);
              return send(400, { message: "fixture lost save response" });
            }
            return response.writeHead(201).end();
          }
          const result = await asUser(database, userId, (tx) => tx.query(
            `update public.trips set title = $4, destination_label = $5, start_date = $6, end_date = $7, traveler_count = $8 ${where} returning id`,
            [...filters, ...fields],
          ));
          return send(200, result.rows);
        }
        if (request.method === "DELETE") {
          const result = await asUser(database, userId, (tx) => tx.query(`delete from public.trips ${where} returning id`, filters));
          return send(200, result.rows);
        }
      } catch {
        return send(400, { message: "fixture database request failed" });
      }
    }

    if (url.pathname === "/rest/v1/rpc/read_shared_trip" && request.method === "POST") {
      sharedReads++;
      if (sharedReadFailure === "connection") return response.destroy();
      if (sharedReadFailure === "rpc") return send(500, { code: "XX000", message: "FIXTURE_INTERNAL_RPC_DETAIL" });
    }
    if (["/rest/v1/itinerary_items", "/rest/v1/trip_places", "/rest/v1/bookings", "/rest/v1/flight_segments",
      "/rest/v1/stay_details", "/rest/v1/tour_details", "/rest/v1/booking_private_details",
      "/rest/v1/rpc/read_shared_trip", "/rest/v1/rpc/read_share_settings", "/rest/v1/rpc/write_share_settings",
      "/rest/v1/trip_preparation", "/rest/v1/rpc/apply_preparation_template", "/rest/v1/rpc/move_preparation",
      "/rest/v1/trip_memory_entries", "/rest/v1/trip_memory_photos", "/rest/v1/trip_visit_marks", "/rest/v1/rpc/set_trip_visit",
      "/rest/v1/rpc/import_trip_schedule",
      "/rest/v1/rpc/save_booking", "/rest/v1/rpc/delete_booking", "/rest/v1/rpc/save_trip_place", "/rest/v1/rpc/delete_trip_place",
      "/rest/v1/rpc/authorize_place_search", "/rest/v1/rpc/save_itinerary_item", "/rest/v1/rpc/update_trip_period",
      "/rest/v1/rpc/swap_itinerary_items", "/rest/v1/rpc/place_itinerary_item"].includes(url.pathname)) {
      const userId = issuedTokens.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
      try {
        return await handlePlanRequest({ database, userId, method: request.method, url, readJson, send, failedSaves: failedItinerarySaves });
      } catch {
        return send(400, { message: "fixture plan request failed" });
      }
    }
    return send(404, { code: "not_found", message: "fixture route not found" });
  });

  await new Promise<void>((resolve, reject) => {
    provider.once("error", reject).listen(e2ePorts.provider, e2eHost, resolve);
  });
});

test.beforeEach(async () => {
  legacyLedgerRequests = 0;
  failNextTripRead = false;
  sharedReadFailure = undefined;
  sharedReads = 0;
  pkceChallenge = undefined;
  await database.exec("truncate table public.booking_private_details, public.flight_segments, public.stay_details, public.tour_details, " +
    "kioku_private.trip_share_links, public.trip_expenses, public.trip_budgets, public.trip_preparation, " +
    "public.trip_memory_entries, public.trip_memory_photos, public.trip_visit_marks, " +
    "public.bookings, public.itinerary_items, public.trip_places, public.trips");
});

test.afterAll(async () => {
  releaseEmailRequest?.();
  provider?.closeAllConnections();
  await new Promise<void>((resolve) => {
    if (provider?.listening) provider.close(() => resolve());
    else resolve();
  });
  await database?.close();
});

test("a visitor is denied a configured protected route without a verified session", async ({ request }) => {
  const response = await request.get("/trips/new", { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  expect(response.headers().location).toBe("/login");
});

test("suite preparation applies templates once and updates the travel home", async ({ page }) => {
  const trip = await seedFiveDayTrip("가상 준비 여행");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await page.getByRole("link", { name: "준비 목록 열기" }).click();
  await page.getByText("여행 준비 템플릿", { exact: true }).click();
  await page.getByRole("button", { name: "일본 기본 템플릿" }).click();
  const item = page.getByRole("button", { name: "여권 유효기간 확인 완료", exact: true });
  await expect(item).toBeVisible();
  await page.getByRole("button", { name: "일본 기본 템플릿" }).click();
  await expect(item).toHaveCount(1);
  await item.click();
  await expect(page.getByRole("button", { name: "여권 유효기간 확인 미완료로 변경" })).toBeVisible();
  await page.goto(trip);
  await expect(page.getByText("14개 중 1개 완료 · 7%")).toBeVisible();
});

test("suite offline saves an owner snapshot, reloads disconnected and clears on sign out", async ({ page, context, request }) => {
  const trip = await seedFiveDayTrip("가상 오프라인 삿포로");
  const tripId = trip.split("/").at(-1)!;
  const endpoint = "/api/offline/" + tripId;
  expect((await (await request.get("/manifest.webmanifest")).json()).start_url).toBe("/trips");
  expect((await request.get(endpoint)).status()).toBe(401);
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/offline");
  const response = await page.request.get(endpoint);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(Object.keys(await response.json()).sort()).toEqual(["owner", "savedAt", "snapshot", "tripId"]);
  await page.getByRole("button", { name: "오프라인 수첩 저장" }).click();
  await expect(page.getByText("이 기기에 수첩을 저장했어요.")).toBeVisible();
  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const resources = await Promise.all(names.map(async (name) => (await (await caches.open(name)).keys()).map(({ url }) => new URL(url).pathname)));
    return resources.flat();
  });
  expect(cached).toContain("/offline.html");
  expect(cached.every((path) => !path.startsWith("/api/") && !path.startsWith("/trips"))).toBe(true);

  await page.goto(trip);
  await expect(page.getByText("저장한 수첩이 최신이에요.")).toBeVisible();
  await asUser(database, ownerA, async (tx) => {
    await tx.query("insert into public.itinerary_items(trip_id,title,local_date) values ($1,'가상 변경 일정','2027-02-17')", [tripId]);
  });
  await page.reload();
  await expect(page.getByText("저장 이후 수첩 내용이 바뀌었어요.")).toBeVisible();
  await expect(page.getByRole("link", { name: "최신 수첩으로 갱신하기" })).toHaveAttribute("href", trip + "/offline");

  await page.goto("/trips");
  await expect(page.getByRole("heading", { name: "내 여행" })).toBeVisible();
  await context.setOffline(true);
  const offline = await context.newPage();
  await offline.goto("/trips");
  await expect(offline.getByRole("heading", { name: "오프라인 여행 수첩" })).toBeVisible();
  await offline.getByRole("link", { name: "가상 오프라인 삿포로" }).click();
  await expect(offline.getByRole("heading", { name: "가상 오프라인 삿포로" })).toBeVisible();
  await offline.reload();
  await expect(offline.getByText("인터넷 연결 없이 보고 있습니다.")).toBeVisible();
  await expect(offline.getByRole("heading", { name: "가상 오프라인 삿포로" })).toBeVisible();
  // Trip pages opened or reloaded offline fall back to the static shell, which finds the trip from the path.
  for (const path of [trip + "/itinerary?date=2027-02-17", trip + "/map"]) {
    // Chromium's offline emulation can fire `online` while the next navigation starts, and the shell's
    // reconnect reload then cancels it (CI: /map ERR_ABORTED, frame back on the itinerary). Leave the shell first.
    await offline.goto("about:blank");
    const events: string[] = [];
    const onNav = (frame: import("@playwright/test").Frame) => { if (frame === offline.mainFrame()) events.push("nav " + frame.url()); };
    const onFail = (req: import("@playwright/test").Request) => events.push("fail " + req.url() + " " + req.failure()?.errorText);
    offline.on("framenavigated", onNav);
    offline.on("requestfailed", onFail);
    const reply = await offline.goto(path).catch((error: Error) => { events.push("goto error " + error.message); return null; });
    events.push("reply " + (reply ? reply.status() + " " + reply.url() + " sw=" + reply.fromServiceWorker() : "null"));
    offline.off("framenavigated", onNav);
    offline.off("requestfailed", onFail);
    if (!offline.url().endsWith(path)) console.log("offline shell URL:", offline.url(), "expected suffix:", path, "\n" + events.join("\n"));
    await expect(offline).toHaveURL((url) => url.href.endsWith(path));
    await expect(offline.getByText("인터넷 연결이 없어 이 기기에 저장한 수첩을 보여 드려요.", { exact: false })).toBeVisible({ timeout: 10_000 });
    await expect(offline.getByRole("heading", { name: "가상 오프라인 삿포로" })).toBeVisible({ timeout: 10_000 });
  }
  // At a trip URL the shell reloads into the real page when the connection returns; keep the sign-out check on /offline.html.
  await offline.goto("about:blank"); // Same reconnect-reload race as above: leave the trip-URL shell first.
  await offline.goto("/offline.html?trip=" + tripId);
  await context.setOffline(false);
  await page.goto("/trips");
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/trips");
  await expect(page).toHaveURL(/\/login$/);
  // Check the status line itself so a failure reports what the shell showed instead.
  await expect(offline.locator("#offline-status")).toHaveText(/^이 기기에 저장된 수첩이 없습니다\./);
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/offline");
  await page.getByRole("button", { name: "오프라인 수첩 저장" }).click();
  await expect(page.getByText("이 기기에 수첩을 저장했어요.")).toBeVisible();
  await context.clearCookies();
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-second");
  await expect(page).toHaveURL(/\/trips$/);
  await offline.goto("/offline.html?trip=" + tripId);
  await expect(offline.getByText("이 기기에 저장된 수첩이 없습니다.")).toBeVisible();
  const denied = await page.request.get(endpoint);
  expect(denied.status()).toBe(404);
  expect(denied.headers()["cache-control"]).toContain("no-store");

  await context.clearCookies();
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/offline");
  await page.getByRole("button", { name: "오프라인 수첩 저장" }).click();
  await expect(page.getByText("이 기기에 수첩을 저장했어요.")).toBeVisible();
  await asUser(database, ownerA, async (tx) => {
    await tx.query("delete from public.trips where id=$1", [tripId]);
  });
  await offline.goto("/offline.html");
  await expect(offline.getByText("이 기기에 저장된 수첩이 없습니다.")).toBeVisible();
  await context.setOffline(true);
  await offline.reload();
  await expect(offline.getByText("이 기기에 저장된 수첩이 없습니다.")).toBeVisible();
  await context.setOffline(false);
});

test("suite guide prints a private-field-free A4 Sapporo notebook and applies output options", async ({ page, browser, browserName }, testInfo) => {
  const trip = await seedFiveDayTrip("삿포로 수첩 · 札幌の旅");
  const tripId = trip.split("/").at(-1)!;
  await asUser(database, ownerA, async (tx) => {
    await tx.query("update public.trips set traveler_count=3 where id=$1", [tripId]);
    const { rows: [place] } = await tx.query<{ id: string }>("insert into public.trip_places(trip_id,display_name,address_ja) " +
      "values ($1,'小樽運河','北海道小樽市港町 · 仮の長い住所で印刷時の折り返しを確認します') returning id", [tripId]);
    await tx.query("insert into public.itinerary_items(trip_id,title,local_date,place_id,private_note,shared_note) values " +
      "($1,'삿포로 시내','2027-02-17',null,'FIXTURE_ONLY_PRIVATE_GUIDE','공유용 안내')," +
      "($1,'비에이','2027-02-18',null,null,null),($1,'오타루 산책','2027-02-19',$2,null,null)," +
      "($1,'귀국','2027-02-21',null,null,null)", [tripId, place.id]);
    await tx.query("insert into public.itinerary_items(trip_id,title,local_date) " +
      "select $1,'가상 인쇄 줄 ' || n,'2027-02-19' from generate_series(1,32) n", [tripId]);
    await tx.query("select public.save_booking($1,$2,null,$3)", [tripId, randomUUID(), {
      kind: "STAY", title: "가상 숙소 · Sapporo Hotel by Granbell", status: "CONFIRMED",
      detail: { check_in_local_date: "2027-02-17", check_out_local_date: "2027-02-21" },
      private: { confirmation_reference: "FIXTURE_ONLY_PRIVATE_GUIDE", amount: 11000, currency: "JPY" },
    }]);
    await tx.query("select public.save_trip_budget($1,500000,91234,array['가','나','다'])", [tripId]);
    await tx.query("insert into public.trip_expenses(id,trip_id,title,amount,currency,rate,spent_on,category,payer,shares,prepaid) values ($1,$2,'가상 숙박 사전 결제',11000,'JPY',91234,'2027-02-17','stay',1,array[1,2,3],true)", [randomUUID(),tripId]);
  });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/budget");
  await expect(page).toHaveURL(new URL(trip, appUrl).href);
  await expect(page.getByRole("main")).not.toContainText(/예산|경비|정산/);
  await page.goto(trip + "/more");
  await expect(page.getByRole("main")).not.toContainText(/예산|경비|정산/);
  const visitor = await browser.newContext({ baseURL: appUrl });
  try {
    const other = await visitor.newPage();
    await other.goto("/auth/confirm?type=email&token_hash=local-fixture-second");
    await other.goto(trip + "/budget");
    await expect(other.getByRole("heading", { name: /찾을 수 없어요/ })).toBeVisible();
  } finally { await visitor.close(); }
  await page.goto(trip + "/preparation");
  await page.getByText("여행 준비 템플릿", { exact: true }).click();
  await page.getByRole("button", { name: "일본 기본 템플릿" }).click();
  await page.getByRole("button", { name: "여권 유효기간 확인 완료", exact: true }).click();
  await page.goto(trip + "/offline");
  await page.getByRole("button", { name: "오프라인 수첩 저장" }).click();
  await expect(page.getByText("이 기기에 수첩을 저장했어요.")).toBeVisible();
  await page.context().setOffline(true);
  await page.goto("/offline.html?trip=" + tripId);
  await expect(page.getByRole("heading", { name: "삿포로 수첩 · 札幌の旅" })).toBeVisible();
  await expect(page.getByText(/小樽運河/).first()).toBeVisible();
  await expect(page.getByText(/가상 숙박 사전 결제/)).toHaveCount(0);
  await page.context().setOffline(false);
  await page.goto(trip + "/guide?budget=1");
  const preview = page.getByRole("article", { name: "인쇄 미리보기" });
  await expect(preview.getByText("삿포로 수첩 · 札幌の旅")).toBeVisible();
  await expect(preview.getByText(/小樽運河/).first()).toBeVisible();
  await expect(preview.getByText(/Sapporo Hotel by Granbell/)).toBeVisible();
  await expect(preview.getByText("14개 중 1개 완료 · 7%")).toBeVisible();
  const html = await page.content();
  expect(html).not.toContain("FIXTURE_ONLY_PRIVATE_GUIDE");
  expect(html).not.toContain("500,000원");
  expect(html).not.toContain("11,000");
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("navigation", { name: "여행 바로가기" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "인쇄 / PDF로 저장" })).toHaveCount(0);
  if (browserName === "chromium") {
    const pdf = await page.pdf({ path: testInfo.outputPath("kioku-guide-a4.pdf"), preferCSSPageSize: true, printBackground: true });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  }
  await page.emulateMedia({ media: "screen" });
  await page.getByLabel("특정 날짜만 인쇄 (비우면 전체)").fill("2027-02-19");
  await page.getByLabel("장소 정보", { exact: true }).uncheck();
  await page.getByRole("button", { name: "미리보기 갱신" }).click();
  await expect(preview.getByText("삿포로 시내", { exact: true })).toHaveCount(0);
  await expect(preview.getByText(/小樽運河/)).toHaveCount(0);
  await expect(preview.getByText("오타루 산책", { exact: false })).toBeVisible();
  await expect(preview.getByText(/500,000원|경비 요약/)).toHaveCount(0);
  expect(legacyLedgerRequests).toBe(0);
});

test("memory archive saves a standalone private diary and manual visit status", async ({ page, request }) => {
  const trip = await seedFiveDayTrip("겨울 기록 테스트");
  const tripId = trip.split("/").at(-1)!;
  await asUser(database, ownerA, (tx) => tx.query("insert into public.itinerary_items(trip_id,title,local_date,kind) values ($1,'오타루 가상 방문','2027-02-19','PLACE')", [tripId]));
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/memory?date=2027-02-19");
  const writeLink = page.getByRole("link", { name: "일기 쓰기", exact: true });
  await expect(page.getByLabel("일기 제목")).toBeHidden();
  await writeLink.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("일기 제목")).toBeFocused();
  await expect(page.locator("#write-memory").getByLabel("기록 날짜")).toHaveValue("2027-02-19");
  await page.getByLabel("일기 제목").fill("첫 가상 기억");
  await page.getByLabel("일기 본문").fill("소유자만 보는 가상 일기");
  await page.getByRole("link", { name: "사진 추가", exact: true }).click();
  const files = page.getByLabel("사진 파일", { exact: true });
  await expect(files).toBeFocused();
  await expect(page.getByLabel("사진 날짜")).toHaveValue("2027-02-19");
  await files.setInputFiles({ name: "fixture.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1sAAAAASUVORK5CYII=", "base64") });
  await expect(page.getByLabel("사진 제목 1")).toHaveValue("fixture");
  await writeLink.click();
  await expect(page.getByLabel("일기 본문")).toHaveValue("소유자만 보는 가상 일기");
  await page.getByRole("link", { name: "사진 추가", exact: true }).click();
  await expect(page.getByLabel("사진 제목 1")).toHaveValue("fixture");
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/photo-composer-320.png`, animations: "disabled" });
  }
  await page.getByRole("button", { name: "일기 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "첫 가상 기억" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /2027년 2월 19일.*여행 3일차/ })).toBeVisible();
  await expect(page.locator(".memory-note").getByText(/^작성:/)).toBeVisible();
  const photoId = randomUUID();
  await asUser(database, ownerA, (tx) => tx.query(`insert into public.trip_memory_photos
    (id,trip_id,day,title,caption,entry_id)
    select $1,trip_id,day,'가상 겨울 사진','여행 기록에 연결한 사진',id
    from public.trip_memory_entries where trip_id=$2 and title='첫 가상 기억'`, [photoId, tripId]));
  await database.query("update public.trip_memory_photos set phase='ready',width=480,height=240,bytes=2048 where id=$1", [photoId]);
  await page.route(`**/api/memory/${tripId}/${photoId}`, (route) => route.fulfill({
    path: "public/kioku-winter-cover.webp", contentType: "image/webp",
  }));
  await expect(page.getByLabel("방문 상태", { exact: false })).toHaveValue("planned");
  await page.goto(trip + "/itinerary?date=2027-02-19");
  await page.getByLabel("오타루 가상 방문 방문 상태: 방문 예정").click();
  await page.getByRole("button", { name: "방문 완료", exact: true }).click();
  await expect(page.getByLabel("오타루 가상 방문 방문 상태: 방문 완료")).toBeVisible();
  await page.goto(trip + "/memory?date=2027-02-19");
  await expect(page.getByLabel("방문 상태", { exact: false })).toHaveValue("visited");
  const photo = page.getByRole("img", { name: "가상 겨울 사진" });
  await expect(photo).toBeVisible();
  await expect(page.locator(".memory-card").getByRole("link", { name: "첫 가상 기억" })).toHaveAttribute("href", /^#entry-/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/memory-320.png`, fullPage: true, animations: "disabled" });
  }
  const guest = await request.get("/api/memory/" + tripId + "/" + randomUUID());
  expect(guest.status()).toBe(401);
  const snapshot = await page.request.get("/api/offline/" + tripId);
  expect(await snapshot.text()).not.toContain("소유자만 보는 가상 일기");
});

test("product polish groups travel tools and adds, copies and continues imported schedules", async ({ page }) => {
  const trip = await seedFiveDayTrip("가상 삿포로 일정 가져오기");
  await page.setViewportSize({ width: 360, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/more");
  const tools = page.getByRole("navigation", { name: "여행 도구" });
  await expect(tools.getByRole("region", { name: "여행 준비" }).getByRole("link", { name: /준비 목록/ })).toBeVisible();
  await expect(tools.getByRole("region", { name: "여행 수첩" }).getByRole("link", { name: /여행 기억/ })).toBeVisible();
  await expect(tools.getByRole("link", { name: /여행 일정/ })).toHaveCount(0);
  await page.getByRole("navigation", { name: "여행 바로가기" }).getByRole("link", { name: "일정", exact: true }).click();
  await page.getByRole("link", { name: "JSON 일정 가져오기" }).click();
  const data = [
    { title: "가상 오타루 산책", date: "2027-02-19", time: "14:00", endTime: "15:30" },
    { title: "가상 오타루 산책", date: "2027-02-19", time: "14:00" },
    { title: "날짜 미정 가상 후보" },
  ];
  await page.getByLabel("일정 JSON").fill(JSON.stringify(data));
  await page.getByRole("button", { name: "가져오기 미리보기" }).click();
  await expect(page.getByRole("region", { name: "가져오기 결과 미리보기" })).toContainText("중복 · 건너뜀");
  await page.getByRole("button", { name: "확인하고 일정 추가" }).click();
  await expect(page.getByRole("status")).toContainText("2개 추가 · 중복 1개 건너뜀");
  await page.goto(trip + "/itinerary?date=2027-02-19");
  await expect(page.getByRole("heading", { name: "가상 오타루 산책" })).toHaveCount(1);
  await page.getByLabel("가상 오타루 산책 일정 메뉴").click();
  await page.getByRole("link", { name: "가상 오타루 산책 일정 복사" }).click();
  const copy = page.getByRole("dialog", { name: "일정 복사" });
  await expect(copy.getByLabel("일정 이름")).toHaveValue("가상 오타루 산책");
  await expect(copy.getByLabel("종료 시각 (선택)")).toHaveValue("15:30");
  await expect(copy.getByRole("status")).toContainText("소요 시간 · 90분");
  await copy.getByLabel("일정 이름").fill("가상 오타루 산책 복사본");
  await copy.getByLabel("일정 날짜").fill("2027-02-20");
  await copy.getByRole("button", { name: "저장하고 계속 추가" }).click();
  const next = page.getByRole("dialog", { name: "일정 추가" });
  await expect(next.getByLabel("일정 이름")).toHaveValue("");
  await next.getByLabel("일정 이름").fill("유동적인 가상 Day 4");
  await next.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "유동적인 가상 Day 4" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "가상 오타루 산책 복사본" })).toBeVisible();
  await expect(page.locator("[data-schedule-id]").filter({has:page.getByRole("heading",{name:"가상 오타루 산책 복사본"})})).toContainText("14:00–15:30 · 90분");
  const rangeEntry = page.locator("[data-schedule-id]").filter({has:page.getByRole("heading",{name:"가상 오타루 산책 복사본"})});
  const timeBox = await rangeEntry.locator(".editorial-time").boundingBox();
  const cardBox = await rangeEntry.locator(".editorial-entry-card").boundingBox();
  expect(timeBox!.x + timeBox!.width).toBeLessThanOrEqual(cardBox!.x);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({path:"test-results/kq09-mobile.png",fullPage:true});
  const tripId = trip.split("/").at(-1);
  const snapshot = await page.request.get("/api/offline/" + tripId);
  expect((await snapshot.json()).snapshot.schedule.find((row: {title:string}) => row.title === "가상 오타루 산책 복사본").end_local_time).toBe("15:30:00");
  await page.goto(trip + "/guide");
  await expect(page.getByRole("main")).toContainText("14:00–15:30 · 90분");
  await page.goto(trip + "/offline");
  await page.getByRole("button",{name:"오프라인 수첩 저장",exact:true}).click();
  await expect(page.getByText("이 기기에 수첩을 저장했어요.")).toBeVisible();
  await page.context().setOffline(true);
  try {
    await page.goto("/offline.html?trip=" + tripId);
    await expect(page.locator(".offline-item").filter({hasText:"가상 오타루 산책 복사본"})).toContainText("14:00–15:30 · 90분");
  } finally { await page.context().setOffline(false); }
});

test("schedule import previews and saves multiline files and checks duplicates on reselection", async ({ page }) => {
  const trip = await seedFiveDayTrip("가상 파일 가져오기");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/itinerary/import");
  const file = page.getByLabel("JSON 파일 선택");
  const input = page.getByLabel("일정 JSON");
  const preview = page.getByRole("region", { name: "가져오기 결과 미리보기" });
  const previewButton = page.getByRole("button", { name: "가져오기 미리보기" });
  const error = page.getByRole("main").getByRole("alert");
  const json = '[\n  {"title":"가상 시계탑 방문","date":"2027-02-17"}\n]\n';
  const jsonFile = { name: "fixture.json", mimeType: "application/json", buffer: Buffer.from(json) };
  const windowsFile = {
    name: "fixture.JSON", mimeType: "application/octet-stream",
    buffer: Buffer.from("\uFEFF" + json.replaceAll("\n", "\r\n")),
  };

  await expect(file).toBeEnabled();
  await file.setInputFiles(jsonFile);
  await expect(input).toHaveValue(json);
  await previewButton.click();
  await expect(preview).toContainText("추가 예정");
  await page.getByRole("button", { name: "확인하고 일정 추가" }).click();
  await expect(page.getByRole("status")).toContainText("1개 추가 · 중복 0개 건너뜀");

  await expect(file).toHaveValue("");
  await file.setInputFiles(jsonFile);
  await previewButton.click();
  await expect(preview).toContainText("중복 · 건너뜀");
  await expect(page.getByRole("button", { name: "확인하고 일정 추가" })).toHaveCount(0);

  await file.setInputFiles({ ...windowsFile, name: "fixture.txt" });
  await expect(error).toContainText(".json");
  await expect(input).toHaveValue(json);
  await expect(preview).toHaveCount(0);

  await file.setInputFiles({ ...windowsFile, name: "broken.json", buffer: Buffer.from("[") });
  await expect(error).toContainText("JSON 형식이 올바르지 않아요.");
  await expect(input).toHaveValue(json);
  await expect(preview).toHaveCount(0);

  await file.setInputFiles({ ...windowsFile, name: "encoding.json", buffer: Buffer.from([0xff, 0xfe, 0x5b, 0x00]) });
  await expect(error).toContainText("UTF-8");
  await expect(input).toHaveValue(json);

  await file.setInputFiles(windowsFile);
  await expect(error).toHaveCount(0);
  await expect(input).toHaveValue(json);
  await previewButton.click();
  await expect(preview).toContainText("중복 · 건너뜀");
});

test("Google PKCE keeps the existing owner session after refresh and browser restart", async ({}, testInfo) => {
  const tripId = randomUUID();
  const title = "Google 연결 전부터 있던 여행";
  const profile = testInfo.outputPath("chrome-profile");
  const options = { baseURL: appUrl, channel: process.env.PLAYWRIGHT_CHANNEL };
  const signIn = await chromium.launchPersistentContext(profile, options);
  try {
    await asUser(database, ownerA, (tx) => tx.query(
      "insert into public.trips (id, title, destination_label) values ($1, $2, '삿포로')", [tripId, title],
    ));
    try {
      const page = signIn.pages()[0];
      await page.goto("/trips");
      await page.getByRole("button", { name: "Google로 계속하기" }).click();
      await expect(page).toHaveURL(/\/trips$/);
      await expect(page.getByRole("link", { name: title })).toBeVisible();
      expect(refreshedGoogleSession).toBe(true);
      const session = (await signIn.cookies()).find((cookie) => cookie.name.endsWith("-auth-token"));
      expect(session?.httpOnly).toBe(true);
      expect(session?.sameSite).toBe("Lax");
      expect(session?.expires).toBeGreaterThan(Date.now() / 1000);
      await page.reload();
      await expect(page.getByRole("link", { name: title })).toBeVisible();
    } finally {
      await signIn.close();
    }

    const reopened = await chromium.launchPersistentContext(profile, options);
    try {
      const page = reopened.pages()[0];
      await page.goto("/login");
      await expect(page).toHaveURL(/\/trips$/);
      await expect(page.getByRole("link", { name: title })).toBeVisible();
      await page.getByRole("button", { name: "로그아웃" }).click();
      await expect(page).toHaveURL(/\/login$/);
      await page.goto("/trips");
      await expect(page).toHaveURL(/\/login$/);
    } finally {
      await reopened.close();
    }
  } finally {
    await asUser(database, ownerA, (tx) => tx.query("delete from public.trips where id = $1", [tripId]));
  }
});

test("Google sign-in respects the closed signup policy and shows safe callback errors", async ({ page }) => {
  googleSignupDisabled = false;
  try {
    await page.goto("/login");
    await page.getByRole("button", { name: "Google로 계속하기" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("이메일 로그인 링크");
  } finally {
    googleSignupDisabled = true;
  }
  await page.goto("/auth/confirm?flow=google&error_code=signup_disabled&error_description=fixture-private&next=https://example.test");
  await expect(page).toHaveURL(/\/login\?notice=google-account$/);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("등록한 이메일과 같은 Google 계정");
  await expect(page.locator("body")).not.toContainText("fixture-private");
});

test("the login form shows a recoverable error and then acknowledges a request", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/login");
  const email = page.getByLabel("이메일 주소");
  await email.fill("busy@example.test");
  await page.getByRole("button", { name: "로그인 링크 받기" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("잠시 기다린 뒤");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await email.fill(testEmail);
  await page.getByRole("button", { name: "로그인 링크 받기" }).click();
  await expect(page.getByRole("status")).toContainText("받은편지함");
  await expect(page.getByRole("button", { name: "로그인 링크 다시 받기" })).toBeEnabled();
  await expect(page.locator("body")).not.toContainText("sb_publishable_e2e_fixture");
});

test("an expired test link shows a retry prompt", async ({ page }) => {
  await page.goto("/auth/confirm?type=email&token_hash=expired-fixture");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("새 로그인 링크를 요청해 주세요");
});

test("a default-template PKCE code requires the request browser and works only once", async ({ page, context, browser }) => {
  await page.goto("/login");
  await page.getByLabel("이메일 주소").fill("pkce@example.test");
  await page.getByRole("button", { name: "로그인 링크 받기" }).click();
  await expect(page.getByRole("status")).toContainText("받은편지함");

  const callback = `${appUrl}/auth/confirm?code=fixture-issued-code`;
  const otherBrowser = await browser.newContext();
  try {
    const wrongBrowser = await otherBrowser.request.get(callback, { maxRedirects: 0 });
    expect(wrongBrowser.headers().location).toBe("/login?notice=link");
  } finally {
    await otherBrowser.close();
  }

  await page.goto(callback);
  await expect(page).toHaveURL(/\/trips$/);
  await expect(page.getByRole("heading", { name: "내 여행" })).toBeVisible();
  const repeated = await context.request.get(callback, { maxRedirects: 0 });
  expect(repeated.headers().location).toBe("/login?notice=link");
});

test("an email link consumed before the callback guides the visitor to request a new link", async ({ page }) => {
  await page.goto("/auth/confirm#error_code=otp_expired");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("링크를 요청한 브라우저에서");
  await page.getByLabel("이메일 주소").fill("pkce@example.test");
  await page.getByRole("button", { name: "로그인 링크 받기" }).click();
  await expect(page.getByRole("status")).toContainText("받은편지함");
});

test("sending a link announces the pending state and prevents a second submission on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/login");
  await page.getByLabel("이메일 주소").fill("wait@example.test");
  await page.getByRole("button", { name: "로그인 링크 받기" }).click();

  try {
    await expect.poll(() => Boolean(releaseEmailRequest)).toBe(true);
    await expect(page.getByRole("button", { name: "보내는 중…" })).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("이메일 전송 중");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  } finally {
    releaseEmailRequest?.();
    releaseEmailRequest = undefined;
  }
  await expect(page.getByRole("button", { name: "로그인 링크 다시 받기" })).toBeEnabled();
});

test("a verified link opens the responsive trip shell and logout removes access", async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const response = await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  expect(response?.headers()["cache-control"]).toMatch(/no-store/);
  await expect(page).toHaveURL(/\/trips$/);
  await expect(page.getByText("아직 등록된 여행이 없어요.")).toBeVisible();

  const session = (await context.cookies()).find((cookie) => cookie.name.endsWith("-auth-token"));
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const menu = page.getByRole("navigation", { name: "여행 메뉴" });
  const newTrip = menu.getByRole("link", { name: "새 여행" });
  expect((await newTrip.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await newTrip.click();
  await expect(page.getByRole("heading", { name: "새 여행 만들기" })).toBeVisible();
  await expect(newTrip).toHaveAttribute("aria-current", "page");
  await expect(page.getByLabel("여행 이름")).toBeVisible();
  await expect(page.getByRole("button", { name: "여행 만들기" })).toBeEnabled();

  await page.setViewportSize({ width: 1440, height: 900 });
  const sidebar = await menu.boundingBox();
  const main = await page.getByRole("main").boundingBox();
  expect(sidebar).not.toBeNull();
  expect(main).not.toBeNull();
  expect(sidebar!.x + sidebar!.width).toBeLessThan(main!.x);

  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/trips");
  await expect(page).toHaveURL(/\/login$/);
});

test("an owner creates a trip with no dates, edits it and confirms deletion on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.getByRole("link", { name: "첫 여행 만들기" }).click();
  await page.getByLabel("여행 이름").fill("봄빛 여행");
  await page.getByLabel("목적지").fill("교토");
  await page.getByLabel("출발일").fill("2027-03-20");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByText("출발일과 돌아오는 날을 모두 입력해 주세요.")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await expect(page.getByLabel("여행 이름")).toHaveValue("봄빛 여행");
  await page.getByLabel("출발일").fill("");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page).toHaveURL(/\/trips\/[a-f0-9-]{36}$/);
  await expect(page.getByRole("heading", { name: "봄빛 여행" })).toBeVisible();
  await expect(page.locator(".editorial-cover [data-theme=mountain]")).toBeVisible();
  await expect(page.getByText("날짜 미정", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  if (process.env.KIOKU_UI_SCREENSHOTS) await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/home-default-cover-320.png`, animations: "disabled" });

  await page.getByRole("link", { name: "날짜 정하기" }).click();
  await page.getByLabel("여행 이름").fill("봄빛 당일치기");
  await page.getByLabel("출발일").fill("2027-03-20");
  await page.getByLabel("돌아오는 날").fill("2027-03-20");
  await page.getByLabel("여행 인원").fill("2");
  await page.getByRole("button", { name: "변경사항 저장" }).click();
  await expect(page.getByRole("heading", { name: "봄빛 당일치기" })).toBeVisible();
  await expect(page.getByText("당일치기", { exact: true })).toBeVisible();
  await expect(page.getByText("2명", { exact: true })).toBeVisible();

  await expect(page.getByRole("link", { name: "여행 삭제" })).toHaveCount(0);
  const openDeletion = async () => {
    await page.getByRole("link", { name: "여행 편집", exact: true }).click();
    await page.getByRole("region", { name: "여행 관리" }).getByRole("link", { name: "여행 삭제" }).click();
  };
  await openDeletion();
  await expect(page.getByText("삭제한 여행은 되돌릴 수 없어요.")).toBeVisible();
  await expect(page.getByText(/다른 기기는 각각 정리가 필요해요/)).toBeVisible();
  await page.getByRole("link", { name: "취소" }).click();
  await expect(page.getByRole("heading", { name: "봄빛 당일치기" })).toBeVisible();
  await openDeletion();
  await page.getByRole("button", { name: "여행 삭제" }).click();
  await expect(page).toHaveURL(/\/trips$/);
  await expect(page.getByText("아직 등록된 여행이 없어요.")).toBeVisible();
});

test("retry keeps one travel record, and another owner cannot open the trip or its management routes", async ({ page, browser }) => {
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto("/trips/new");
  await page.getByLabel("여행 이름").fill("저장 응답 재시도");
  await page.getByLabel("목적지").fill("도쿄");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("저장하지 못했어요");
  await expect(page.getByLabel("여행 이름")).toHaveValue("저장 응답 재시도");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByRole("heading", { name: "저장 응답 재시도" })).toBeVisible();
  const tripUrl = page.url();
  await page.goto("/trips");
  await expect(page.getByRole("link", { name: /저장 응답 재시도/ })).toHaveCount(1);

  const visitor = await browser.newPage();
  try {
    await visitor.goto(`${new URL(tripUrl).origin}/auth/confirm?type=email&token_hash=local-fixture-second`);
    await expect(visitor.getByText("아직 등록된 여행이 없어요.")).toBeVisible();
    for (const suffix of ["", "/edit", "/delete"]) {
      await visitor.goto(tripUrl + suffix);
      await expect(visitor.getByRole("heading", { name: "여행을 찾을 수 없어요" })).toBeVisible();
      await expect(visitor.getByText("저장 응답 재시도")).toHaveCount(0);
    }
  } finally {
    await visitor.close();
  }
});

test("an older editing tab cannot overwrite a more recent save", async ({ page, context }) => {
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto("/trips/new");
  await page.getByLabel("여행 이름").fill("오래 열린 편집 양식");
  await page.getByLabel("목적지").fill("가나자와");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByRole("heading", { name: "오래 열린 편집 양식" })).toBeVisible();
  await page.getByRole("link", { name: "여행 편집" }).click();
  await expect(page.getByRole("heading", { name: "여행 편집" })).toBeVisible();
  const stale = await context.newPage();
  try {
    await stale.goto(page.url());
    await stale.getByLabel("여행 이름").fill("이전 탭에서 수정");
    await page.getByLabel("여행 이름").fill("먼저 저장한 여행 이름");
    await page.getByRole("button", { name: "변경사항 저장" }).click();
    await expect(page.getByRole("heading", { name: "먼저 저장한 여행 이름" })).toBeVisible();

    await stale.getByRole("button", { name: "변경사항 저장" }).click();
    await expect(stale.getByRole("main").getByRole("alert")).toContainText("여행 정보가 바뀌었거나");
    await expect(stale.getByLabel("여행 이름")).toHaveValue("이전 탭에서 수정");
    await stale.getByRole("link", { name: "최신 여행 정보 보기" }).click();
    await expect(stale.getByRole("heading", { name: "먼저 저장한 여행 이름" })).toBeVisible();
  } finally {
    await stale.close();
  }
});

test("a retry with changed fields explains that the original values were saved", async ({ page }) => {
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto("/trips/new");
  await page.getByLabel("여행 이름").fill("내용을 바꾼 재시도");
  await page.getByLabel("목적지").fill("도쿄");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("저장하지 못했어요");
  await page.getByLabel("목적지").fill("요코하마");
  await page.getByRole("button", { name: "여행 만들기" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("첫 요청으로 여행이 이미 저장됐어요");
  await expect(page.getByLabel("목적지")).toHaveValue("요코하마");
  await page.getByRole("link", { name: "저장된 여행 보기" }).click();
  await expect(page.getByRole("heading", { name: "내용을 바꾼 재시도" })).toBeVisible();
  await expect(page.getByText("도쿄", { exact: true })).toBeVisible();
});

test("the list groups trips by Japan dates and can be reloaded after a data error", async ({ page }) => {
  await asUser(database, ownerB, (tx) => tx.query(`
    insert into public.trips (title, destination_label, start_date, end_date) values
      ('지금 떠난 여행', '고베', '2000-01-01', '2090-01-01'),
      ('다음 여행', '교토', '2090-01-02', '2090-01-04'),
      ('언젠가 떠날 여행', '하코다테', null, null),
      ('지난 여행', '나고야', '2000-01-01', '2000-01-02')
  `));
  failNextTripRead = true;
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-second");
  await expect(page.getByRole("heading", { name: "여행을 불러오지 못했어요" })).toBeVisible();
  await page.getByRole("button", { name: "다시 불러오기" }).click();
  for (const [group, title] of [
    ["여행 중", "지금 떠난 여행"],
    ["다가오는 여행", "다음 여행"],
    ["날짜 미정", "언젠가 떠날 여행"],
    ["지난 여행", "지난 여행"],
  ]) {
    await expect(page.getByRole("region", { name: group, exact: true }).getByRole("link", { name: title, exact: true })).toBeVisible();
  }
});

async function seedFiveDayTrip(title: string) {
  const { rows: [trip] } = await asUser(database, ownerA, (tx) => tx.query<{ id: string }>(`
    insert into public.trips (title,destination_label,start_date,end_date)
      values ($1,'홋카이도','2027-02-17','2027-02-21') returning id
  `, [title]));
  return `/trips/${trip.id}`;
}

/**
 * A fictional five-day trip shaped like the owner's Otaru day: on Day 3 (2027-02-19) seven of eight schedules link a place
 * and only three of those places have coordinates. Coordinates are public landmark positions; nothing comes from real trip data.
 * Day 1 has two consecutive located visits, Day 2 one located place and Day 4 linked places without coordinates.
 */
async function seedOtaruTrip(title = "오타루 지도 검증 수첩") {
  const trip = await seedFiveDayTrip(title);
  const tripId = trip.split("/").at(-1)!;
  const places = await asUser(database, ownerA, async (tx) => {
    const { rows } = await tx.query<{ id: string; display_name: string }>(`insert into public.trip_places
      (trip_id,display_name,address_text,address_ja,latitude,longitude) values
      ($1,'오타루역','홋카이도 오타루시 이나호 2','北海道小樽市稲穂2丁目',null,null),
      ($1,'삼각시장','홋카이도 오타루시 이나호 3','北海道小樽市稲穂3丁目10-16',43.19768,140.99446),
      ($1,'사카이마치 거리',null,'北海道小樽市堺町',null,null),
      ($1,'기타이치 가라스 3호관',null,null,null,null),
      ($1,'오타루 오르골당 본관','홋카이도 오타루시 스미요시초 4-1','北海道小樽市住吉町4-1',43.19237,141.00466),
      ($1,'르타오 본점',null,null,null,null),
      ($1,'오타루 운하','홋카이도 오타루시 미나토마치','北海道小樽市港町',43.19983,141.00214),
      ($1,'오도리 공원',null,'北海道札幌市中央区大通西',43.0606,141.3488),
      ($1,'삿포로 TV 타워',null,'北海道札幌市中央区大通西1',43.0611,141.3564),
      ($1,'니조 시장',null,'北海道札幌市中央区南3条東1',43.0574,141.3571),
      ($1,'삿포로 시계탑',null,null,null,null),
      ($1,'시로이 고이비토 파크',null,null,null,null),
      ($1,'모이와산 로프웨이',null,null,null,null)
      returning id, display_name`, [tripId]);
    const id = (name: string) => rows.find((row) => row.display_name === name)!.id;
    await tx.query(`insert into public.itinerary_items (trip_id,title,kind,local_date,time_mode,fixed_local_time,place_id) values
      ($1,'신치토세 공항 도착','MOVE','2027-02-17','FIXED','12:00',null),
      ($1,'오도리 공원 산책','PLACE','2027-02-17','FIXED','15:00',$9),
      ($1,'TV 타워 야경','PLACE','2027-02-17','FIXED','18:00',$10),
      ($1,'니조 시장 아침','PLACE','2027-02-18','FIXED','08:00',$11),
      ($1,'시계탑 들르기','PLACE','2027-02-18','FIXED','11:00',$12),
      ($1,'오타루역 도착','MOVE','2027-02-19','FIXED','09:00',$2),
      ($1,'삼각시장 아침 해산물','PLACE','2027-02-19','FIXED','09:30',$3),
      ($1,'사카이마치 거리 산책','PLACE','2027-02-19','FIXED','11:00',$4),
      ($1,'유리 공방 구경','PLACE','2027-02-19','FIXED','12:00',$5),
      ($1,'오르골당 본관','PLACE','2027-02-19','FIXED','13:30',$6),
      ($1,'르타오 디저트','PLACE','2027-02-19','FIXED','15:00',$7),
      ($1,'오타루 운하 야경','PLACE','2027-02-19','FIXED','17:00',$8),
      ($1,'삿포로로 돌아가기','MOVE','2027-02-19','FIXED','19:00',null),
      ($1,'시로이 고이비토 파크','PLACE','2027-02-20','FIXED','10:00',$13),
      ($1,'모이와산 야경','PLACE','2027-02-20','FIXED','18:00',$14)`,
    [tripId, id("오타루역"), id("삼각시장"), id("사카이마치 거리"), id("기타이치 가라스 3호관"), id("오타루 오르골당 본관"),
      id("르타오 본점"), id("오타루 운하"), id("오도리 공원"), id("삿포로 TV 타워"), id("니조 시장"), id("삿포로 시계탑"),
      id("시로이 고이비토 파크"), id("모이와산 로프웨이")]);
    return Object.fromEntries(rows.map((row) => [row.display_name, row.id]));
  });
  return { trip, tripId, places };
}

async function seedCompanionReviewTrip() {
  const trip = await seedFiveDayTrip("검수용 가상 동행 수첩");
  const id = trip.split("/").at(-1)!;
  const key = randomBytes(32);
  const issued = issueShareToken(id, key);
  await asUser(database, ownerA, async (tx) => {
    await tx.query("insert into public.itinerary_items (trip_id,title,local_date,private_note) values " +
      "($1,'첫날 가상 산책','2027-02-17','FIXTURE_PRIVATE_COMPANION_NOTE'),($1,'둘째 날 가상 산책','2027-02-18',null)", [id]);
    await tx.query("select public.write_share_settings($1,0,'issue',null,true,false,$2,$3)", [id, issued.hash, issued.encryptedToken]);
  });
  await seedFiveDayTrip("FIXTURE_OTHER_COMPANION_TRIP");
  const token = readShareToken(issued.encryptedToken, id, key)!;
  return { trip, id, token };
}

test("review skip link moves focus and preserves the companion URL and selected day", async ({ page }) => {
  const { trip, token } = await seedCompanionReviewTrip();
  await page.setViewportSize({ width: 390, height: 844 });
  const skip = page.getByText("본문으로 건너뛰기", { exact: true });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await expect(page.getByRole("heading", { name: "검수용 가상 동행 수첩" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();
  await page.context().clearCookies();

  let requests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/shared") requests++;
  });

  for (const query of ["", "?date=2027-02-18"]) {
    await page.goto(`/s${query}#${token}`);
    const heading = page.getByRole("heading", { name: query ? "둘째 날 가상 산책" : "검수용 가상 동행 수첩" });
    await expect(heading).toBeVisible();
    const before = sharedReads;
    const beforeRequests = requests;
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();
    expect(new URL(page.url()).hash === `#${token}`).toBe(true);
    expect(new URL(page.url()).search).toBe(query);
    await expect(heading).toBeVisible();
    if (query) await expect(page.getByRole("navigation", { name: "공유 일정 날짜" }).getByRole("link", { name: /Day 2/ }))
      .toHaveAttribute("aria-current", "date");
    expect(sharedReads).toBe(before);
    expect(requests).toBe(beforeRequests);
    expect(await page.locator("#main-content").evaluate((main) => Math.abs(main.getBoundingClientRect().top))).toBeLessThan(2);
  }
});

test("review shared server distinguishes RPC and connection outages from revoked links", async ({ page, request }) => {
  const { id, token } = await seedCompanionReviewTrip();
  const invalid = randomBytes(32).toString("base64url");
  const fragmentRead = (value: string) => request.post("/api/shared", { data: value });
  const pathRead = () => request.get(`/api/shared/${token}`);
  for (const response of [await fragmentRead(token), await pathRead()]) {
    expect(response.status()).toBe(200);
    expect(await response.text()).not.toMatch(/FIXTURE_PRIVATE|FIXTURE_OTHER/);
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
  }
  const invalidResponse = await fragmentRead(invalid);
  expect(invalidResponse.status()).toBe(404);
  const invalidBody = await invalidResponse.json();
  const before = sharedReads;
  expect((await fragmentRead("invalid")).status()).toBe(404);
  expect(sharedReads).toBe(before);
  for (const mode of ["rpc", "connection"] as const) {
    sharedReadFailure = mode;
    for (const response of [await fragmentRead(token), await pathRead()]) {
      expect(response.status()).toBe(503);
      expect(await response.json()).toEqual({ error: "공유 여행을 불러오지 못했어요" });
      expect(response.headers()["cache-control"]).toContain("no-store");
      expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    }
  }
  await page.goto(`/s/${token}/day/2027-02-18`);
  await expect(page.getByRole("heading", { name: "공유 여행을 불러오지 못했어요" })).toBeVisible();
  sharedReadFailure = undefined;
  await page.getByRole("button", { name: "다시 불러오기" }).click();
  await expect(page.getByRole("heading", { name: "둘째 날 가상 산책" })).toBeVisible();

  const url = `/s?date=2027-02-18#${token}`;
  const unavailable = page.getByRole("heading", { name: "공유 여행을 불러오지 못했어요" });
  sharedReadFailure = "rpc";
  await page.goto(url);
  await expect(unavailable).toBeVisible();
  sharedReadFailure = undefined;
  await page.getByRole("button", { name: "다시 불러오기" }).click();
  await expect(page.getByRole("heading", { name: "둘째 날 가상 산책" })).toBeVisible();
  sharedReadFailure = "connection";
  await page.reload();
  await expect(unavailable).toBeVisible();
  await expect(page.getByRole("heading", { name: "둘째 날 가상 산책" })).toHaveCount(0);
  await asUser(database, ownerA, (tx) => tx.query("select public.write_share_settings($1,1,'stop',null,true,false,null,null)", [id]));
  sharedReadFailure = undefined;
  await page.getByRole("button", { name: "다시 불러오기" }).click();
  await expect(page.getByRole("heading", { name: "공유 링크를 열 수 없어요" })).toBeVisible();
  for (const response of [await fragmentRead(token), await pathRead()]) {
    expect(response.status()).toBe(404);
    expect(await response.json()).toEqual(invalidBody);
  }
});

test("companion history revalidates a revoked guide on back and forward navigation", async () => {
  const { id, token } = await seedCompanionReviewTrip();
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.addEventListener("pageshow", (event) => {
        if (!event.persisted || location.pathname !== "/s") return;
        const main = document.getElementById("main-content");
        sessionStorage.setItem("fixture-companion-restored", main?.hidden ? "hidden" : "visible");
      });
    });
    await page.goto(`${appUrl}/s?date=2027-02-18#${token}`);
    const entry = page.getByRole("heading", { name: "둘째 날 가상 산책" });
    await expect(entry).toBeVisible();
    await page.goto(`${appUrl}/login`);
    const before = sharedReads;
    await asUser(database, ownerA, (tx) => tx.query("select public.write_share_settings($1,1,'stop',null,true,false,null,null)", [id]));
    await page.goBack({ waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: "공유 링크를 열 수 없어요" })).toBeVisible();
    await expect(entry).toHaveCount(0);
    expect(sharedReads).toBeGreaterThan(before);
    const restored = await page.evaluate(() => sessionStorage.getItem("fixture-companion-restored"));
    console.log(`Companion BFCache observation: ${restored ?? "fresh navigation"}`);
    await page.goForward({ waitUntil: "commit" });
    await expect(page).toHaveURL(/\/login$/);
  } finally {
    await browser.close();
  }
});

test("travel-day home opens the next timed place and the selected day's map on mobile", async ({ page }) => {
  const today = japanDate();
  const trip = await asUser(database, ownerA, async (tx) => {
    const { rows: [trip] } = await tx.query<{ id: string }>(`insert into public.trips
      (title,destination_label,start_date,end_date,traveler_count)
      values ('가상 겨울 수첩','홋카이도',$1::date-2,$1::date+2,3) returning id`, [today]);
    const { rows: [place] } = await tx.query<{ id: string }>(`insert into public.trip_places
      (trip_id,display_name,latitude,longitude) values ($1,'가상 시내 짐 보관소',43.068,141.35) returning id`, [trip.id]);
    await tx.query(`insert into public.trip_places (trip_id,display_name) values ($1,'다른 날 후보 장소')`, [trip.id]);
    await tx.query(`insert into public.itinerary_items (trip_id,title,local_date,time_mode,fixed_local_time,place_id)
      values ($1,'짐 찾기',$2::date,'FIXED','23:59',$3),
             ($1,'짐 찾기',$2::date+1,'FIXED','23:59',$3),
             ($1,'유동 일정',$2::date,'UNSCHEDULED',null,null)`, [trip.id, today, place.id]);
    await tx.query("select public.save_booking($1,$2,null,$3)", [trip.id, randomUUID(), {
      kind: "STAY", title: "가상 연박 숙소", status: "CONFIRMED", detail: {
        check_in_local_date: shiftDay(today, -1), check_out_local_date: shiftDay(today, 1),
      },
    }]);
    await tx.query("insert into public.bookings (trip_id,kind,title,status) values ($1,'TOUR','취소된 가상 투어','CANCELLED')", [trip.id]);
    return trip.id;
  });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`/trips/${trip}`);
  const next = page.getByRole("region", { name: "다음 일정" });
  await expect(next).toBeInViewport();
  await expect(next.getByText("23:59")).toBeVisible();
  await expect(next.getByRole("link", { name: "다음 장소 길찾기" })).toHaveAttribute("href", /destination=43\.068%2C141\.35/);
  const todayBooking = page.getByRole("region", { name: "오늘 확인할 예약" });
  await expect(todayBooking.getByRole("link", { name: /가상 연박 숙소/ })).toBeVisible();
  await expect(todayBooking.getByText("취소된 가상 투어")).toHaveCount(0);
  const nextPlace = next.getByRole("link", { name: "가상 시내 짐 보관소" });
  await nextPlace.click();
  await expect(page).toHaveURL(/filter=date&place=/);
  await expect(page.getByRole("article", { name: "선택한 장소" }).getByRole("heading", { name: "가상 시내 짐 보관소" })).toBeVisible();
  await expect(page.getByRole("article", { name: "선택한 장소" }).getByRole("link", { name: "짐 찾기" })).toHaveCount(2);
  await page.goBack();
  const todayLink = page.getByRole("link", { name: "오늘 일정 바로가기" });
  await expect(todayLink).toHaveAttribute("href", /\/itinerary\?date=\d{4}-\d{2}-\d{2}$/);
  await todayLink.click();
  await expect(page).toHaveURL(/\/itinerary\?date=\d{4}-\d{2}-\d{2}$/);
  const day = new URL(page.url()).searchParams.get("date");
  await expect(page.getByRole("heading", { name: "짐 찾기" })).toBeVisible();
  await page.getByRole("navigation", { name: "여행 바로가기" }).getByRole("link", { name: "지도", exact: true }).click();
  await expect(page).toHaveURL(`/trips/${trip}/map?date=${day}&filter=date`);
  await expect(page.getByText("가상 시내 짐 보관소", { exact: true })).toBeVisible();
  await expect(page.getByText("다른 날 후보 장소", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/trips/${trip}`);
  await expect(next.getByRole("link", { name: /짐 찾기/ })).toHaveAttribute("href", /#schedule-[0-9a-f-]+$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);

  await page.clock.install({ time: new Date(`${today}T12:34:20+09:00`) });
  await page.reload();
  const localClock = page.locator("p", { hasText: "일본 현지" }).locator("time");
  await expect(localClock).toHaveText("12:34");
  await page.clock.fastForward(40_000);
  await expect(localClock).toHaveText("12:35");
});

test("release trip adds a saved candidate to the flexible day and preserves its itinerary link", async ({ page }) => {
  const trip = await seedFiveDayTrip("삿포로 가상 5일 수첩");
  const tripId = trip.split("/").at(-1);
  await asUser(database, ownerA, async (tx) => {
    await tx.query("update public.trips set traveler_count=3 where id=$1", [tripId]);
    await tx.query("insert into public.trip_places (trip_id,display_name,address_text) values ($1,'가상 자유일 공원','札幌市中央区')", [tripId]);
    await tx.query("select public.save_booking($1,$2,null,$3)", [tripId, randomUUID(), {
      kind: "STAY", title: "가상 숙소 · Sapporo Hotel by Granbell", status: "PENDING", detail: {
        check_in_local_date: "2027-02-17", check_out_local_date: "2027-02-21",
      },
    }]);
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await expect(page.getByRole("heading", { name: "삿포로 가상 5일 수첩" })).toBeVisible();
  for (const width of [320, 360, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.setViewportSize({ width: 375, height: 844 });
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/release-home-375.png`, animations: "disabled" });
  }
  await page.getByRole("link", { name: "후보 장소", exact: true }).click();
  await page.getByRole("button", { name: /가상 자유일 공원/ }).click();
  const place = page.getByRole("article", { name: "선택한 장소" });
  await expect(place.getByRole("link", { name: "Google Maps 길찾기" })).toHaveAttribute("href", /google\.com\/maps/);
  await place.getByRole("link", { name: "일정에 추가" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("일정 이름")).toHaveValue("가상 자유일 공원");
  await dialog.locator('input[name="local_date"]').fill("2027-02-20");
  await dialog.getByRole("button", { name: "일정 저장" }).click();
  await expect(page).toHaveURL(/itinerary\?date=2027-02-20$/);
  const entry = page.locator("[data-schedule-id]").filter({ hasText: "가상 자유일 공원" });
  await expect(entry.getByText("시간 미정")).toBeVisible();
  // The day view selects the row on its map; the place detail stays one step away in the row.
  await entry.getByRole("button", { name: "방문 1 · 가상 자유일 공원 선택" }).click();
  await expect(entry.getByText("좌표 없음", { exact: true })).toBeVisible();
  await entry.getByRole("link", { name: "가상 자유일 공원 장소 상세" }).click();
  await place.getByRole("link", { name: "가상 자유일 공원" }).click();
  await expect(page).toHaveURL(/date=2027-02-20#schedule-/);
  const result = await asUser(database, ownerA, (tx) => tx.query("select id from public.trip_places where trip_id=$1", [tripId]));
  expect(result.rows).toHaveLength(1);
});

test("release trip home labels upcoming, empty active, and finished trips without suggesting a past appointment", async ({ page }) => {
  const today = japanDate();
  const { rows } = await asUser(database, ownerA, (tx) => tx.query<{ id: string; title: string }>(`insert into public.trips
    (title,destination_label,start_date,end_date) values
    ('가상 출발 전','교토',$1::date+2,$1::date+6), ('가상 여행 중','교토',$1::date-1,$1::date+1),
    ('가상 종료 여행','교토',$1::date-6,$1::date-2),
    ('가상 한글 여행 제목의 어절 줄바꿈 검증용 수첩','교토',$1::date+3,$1::date+4),
    (repeat('한', 75),'교토',$1::date+3,$1::date+4) returning id,title`, [today]));
  const id = (title: string) => rows.find((row) => row.title === title)!.id;
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/trips/${id("가상 출발 전")}`);
  await expect(page.getByText("출발까지 D-2")).toBeVisible();
  await expect(page.getByRole("heading", { name: "다음 일정" })).toHaveCount(0);
  const firstDay = shiftDay(shiftDay(today, 1)!, 1);
  await expect(page.getByRole("link", { name: /월 .*일 · 첫날 일정/ }).first()).toHaveAttribute("href", new RegExp(firstDay + "$"));
  const firstPlan = page.getByRole("region", { name: "첫 여행 계획" });
  await expect(firstPlan.getByRole("link", { name: "장소 찾기" })).toHaveAttribute("href", /\/map\?.*mode=add/);
  await expect(firstPlan.getByRole("link", { name: /JSON/ })).toHaveCount(0);
  await page.goto(`/trips/${id("가상 여행 중")}`);
  const phase = page.locator(".editorial-kicker");
  await expect(phase).toContainText("Day 2 · 일본 현지");
  await expect(phase.locator("time")).toHaveText(/^\d{2}:\d{2}$/);
  const shortcuts = page.getByRole("navigation", { name: "여행 중 바로가기" });
  await expect(shortcuts.getByRole("link", { name: "오늘 장소" })).toBeVisible();
  await expect(page.getByText("오늘 등록된 일정이 없어요.")).toBeVisible();
  const summary = page.getByRole("region", { name: "오늘 일정", exact: true });
  await expect(summary.getByRole("heading", { name: "오늘 일정", exact: true })).toBeInViewport();
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/active-home-390.png`, animations: "disabled" });
  }
  await shortcuts.getByRole("link", { name: "오늘 여행 기록하기" }).click();
  await expect(page.getByLabel("일기 제목")).toBeFocused();
  await expect(page.locator("#write-memory").getByLabel("기록 날짜")).toHaveValue(today);
  await page.goto(`/trips/${id("가상 여행 중")}`);
  await shortcuts.getByRole("link", { name: "사진 추가" }).click();
  await expect(page.getByLabel("사진 파일", { exact: true })).toBeFocused();
  await expect(page.getByLabel("사진 날짜")).toHaveValue(today);
  await page.goto(`/trips/${id("가상 종료 여행")}`);
  await expect(phase).toHaveText("여행 종료");
  await expect(page.getByRole("region", { name: "여행의 기억" }).getByRole("link", { name: "여행 가이드 내보내기" })).toBeVisible();
  await expect(page.getByRole("link", { name: "여행 기억 열기" })).toBeInViewport();
  await expect(page.getByRole("link", { name: "예약 전체 보기" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "다음 일정" })).toHaveCount(0);
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/finished-home-390.png`, animations: "disabled" });
  }

  const longTitle = "가상 한글 여행 제목의 어절 줄바꿈 검증용 수첩";
  await asUser(database, ownerA, (tx) => tx.query(`insert into public.itinerary_items (trip_id,title,local_date)
    select id,'가상 첫날 일정',start_date from public.trips where id=$1`, [id(longTitle)]));
  await page.goto(`/trips/${id(longTitle)}`);
  const title = page.getByRole("heading", { name: longTitle, exact: true });
  expect(await page.locator("#trip-days-heading").evaluate((heading) =>
    Boolean(heading.compareDocumentPosition(document.querySelector("#home-readiness")!) & Node.DOCUMENT_POSITION_FOLLOWING),
  )).toBe(true);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(title).toHaveCSS("word-break", "keep-all");
    await expect(title).toHaveCSS("overflow-wrap", "anywhere");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.KIOKU_UI_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/upcoming-home-${width}.png`, animations: "disabled" });
    }
  }
  await page.goto(`/trips/${id("한".repeat(75))}`);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test("M2 sorts five Japan travel days with three time modes on mobile and desktop", async ({ page }) => {
  const trip = await seedFiveDayTrip("겨울 여행");
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await page.getByRole("link", { name: "일정 보기" }).click();
  const calendar = page.getByRole("navigation", { name: "일정 날짜 이동" });
  await expect(calendar.getByRole("link", { name: /^2027/ })).toHaveCount(5);
  await expect(page.getByLabel("볼 날짜")).toBeHidden();
  await calendar.getByText("날짜 직접 이동").click();
  await expect(page.getByLabel("볼 날짜")).toHaveValue("2027-02-17");
  await calendar.getByText("날짜 직접 이동").click();
  await calendar.getByRole("link", { name: "2027. 2. 19." }).click();
  await expect(page).toHaveURL(/itinerary\?date=2027-02-19$/);
  await expect(page.getByText("이 날짜에 등록된 일정이 없어요.")).toBeVisible();

  async function add(title: string, time?: string, period?: string) {
    await page.getByRole("link", { name: "일정 추가" }).click();
    await page.getByLabel("일정 이름").fill(title);
    if (time || period) {
      await page.getByText("일정 상세 설정", { exact: true }).click();
      await expect(page.getByLabel("일정 날짜", { exact: true })).toHaveValue("2027-02-19");
      await page.getByLabel("일정 시간").selectOption(time ? "FIXED" : "PERIOD");
      if (time) await page.getByLabel("일본 현지 시각").fill(time);
      if (period) await page.getByLabel("시간대", { exact: true }).selectOption(period);
    }
    await page.getByRole("button", { name: "일정 저장", exact: true }).click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  }

  await add("늦은 출발", "11:10");
  await add("저녁 약속", undefined, "EVENING");
  await add("오후 운하", undefined, "AFTERNOON");
  await add("아침 산책", "09:20");
  await add("아침 사진", "09:20");
  await add("오전 시장", undefined, "MORNING");
  await add("시간 미정 카페");
  const entries = page.getByRole("region", { name: "날짜별 일정" }).locator("ol").getByRole("heading");
  await expect(entries).toHaveText(["오전 시장", "아침 산책", "아침 사진", "늦은 출발", "오후 운하", "저녁 약속", "시간 미정 카페"]);
  await expect(page.getByRole("button", { name: "늦은 출발 위로" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "오후 운하 위로" })).toHaveCount(0);
  const up = page.getByRole("button", { name: "아침 사진 위로" });
  expect((await up.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await up.click();
  await expect(entries).toHaveText(["오전 시장", "아침 사진", "아침 산책", "늦은 출발", "오후 운하", "저녁 약속", "시간 미정 카페"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  await page.setViewportSize({ width: 1440, height: 900 });
  const photo = page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: "아침 사진" }) });
  const walk = page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: "아침 산책" }) });
  const handle = photo.locator("[draggable=true]");
  await expect(handle).toBeVisible();
  await handle.dragTo(walk.getByRole("heading"));
  await expect(entries).toHaveText(["오전 시장", "아침 산책", "아침 사진", "늦은 출발", "오후 운하", "저녁 약속", "시간 미정 카페"]);
  await page.reload();
  await expect(entries).toHaveText(["오전 시장", "아침 산책", "아침 사진", "늦은 출발", "오후 운하", "저녁 약속", "시간 미정 카페"]);
  await calendar.getByText("날짜 직접 이동").click();
  await page.getByRole("link", { name: "다음 날짜" }).click();
  await calendar.getByText("날짜 직접 이동").click();
  await expect(page.getByLabel("볼 날짜")).toHaveValue("2027-02-20");
  await expect(page.getByText("이 날짜에 등록된 일정이 없어요.")).toBeVisible();
});

test("M2 archives and restores a linked afternoon item and confirms dates outside the trip", async ({ page, baseURL }) => {
  const trip = await seedFiveDayTrip("오타루 여행");
  const id = trip.split("/").at(-1);
  await asUser(database, ownerA, async (tx) => {
    const { rows: [place] } = await tx.query<{ id: string }>("insert into public.trip_places (trip_id,display_name) values ($1,'오타루 운하') returning id", [id]);
    await tx.query(`insert into public.itinerary_items (trip_id,title,local_date,time_mode,period,place_id,private_note,shared_note)
      values ($1,'운하 산책','2027-02-19','PERIOD','AFTERNOON',$2,'개인 준비 메모','동행 안내')`, [id, place.id]);
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`${trip}/itinerary?date=2027-02-19`);
  await expect(page.locator("[data-schedule-id]").getByText("오타루 운하", { exact: true })).toBeVisible();
  await page.locator('summary[aria-label="운하 산책 일정 메뉴"]').click();
  await page.getByRole("button", { name: "후보로 보관" }).click();
  await expect(page.getByRole("heading", { name: "후보함" })).toBeVisible();
  await expect(page.getByText(/원래 날짜 2027\. 2\. 19/)).toBeVisible();
  await page.getByRole("link", { name: "후보 추가" }).click();
  await page.getByLabel("일정 이름").fill("위치 미정 후보");
  await page.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "위치 미정 후보" })).toBeVisible();
  await page.locator('summary[aria-label="운하 산책 일정 메뉴"]').click();
  await page.getByRole("link", { name: "복원", exact: true }).click();
  await page.getByRole("button", { name: "원래 일정으로 복원" }).click();
  await expect(page).toHaveURL(/date=2027-02-19$/);
  await expect(page.locator("[data-schedule-id]").getByText("오후", { exact: true })).toBeVisible();
  await expect(page.getByText(/개인 준비 메모/)).toBeVisible();
  await expect(page.getByText(/동행 안내/)).toBeVisible();
  await expect(page.locator("[data-schedule-id]").getByText("오타루 운하", { exact: true })).toBeVisible();

  await page.locator('summary[aria-label="운하 산책 일정 메뉴"]').click();
  await page.getByRole("link", { name: "운하 산책 날짜 이동" }).click();
  await page.getByLabel("옮길 날짜").fill("2027-02-22");
  await page.getByRole("button", { name: "날짜 이동", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("여행 기간 밖");
  await expect(page.getByLabel("옮길 날짜")).toHaveValue("2027-02-22");
  const { rows: [unmoved] } = await asUser(database, ownerA, (tx) => tx.query<{ local_date: string }>(
    "select local_date::text from public.itinerary_items where trip_id=$1 and title='운하 산책'", [id],
  ));
  expect(unmoved.local_date).toBe("2027-02-19");
  await page.getByRole("button", { name: "기간 밖 일정 저장 확인" }).click();
  const outside = page.getByRole("region", { name: "여행 기간 밖 일정" });
  await expect(outside.getByRole("heading", { name: "운하 산책" })).toBeVisible();

  await page.getByRole("link", { name: "일정 추가" }).click();
  await page.getByLabel("일정 이름").fill("사전 준비");
  await page.getByText("일정 상세 설정", { exact: true }).click();
  await page.getByLabel("일정 날짜", { exact: true }).fill("2027-02-16");
  await page.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("2027. 2. 16.");
  await page.getByRole("button", { name: "기간 밖 일정 저장 확인" }).click();
  await expect(outside.getByRole("heading", { name: "사전 준비" })).toBeVisible();

  await page.goto(`${trip}/edit`);
  await page.getByLabel("돌아오는 날").fill("2027-02-22");
  await page.getByRole("button", { name: "변경사항 저장" }).click();
  const impact = page.getByRole("main").getByRole("alert");
  await expect(impact).toContainText("일정 1개");
  await expect(impact).toContainText("2027. 2. 22.");
  await expect(impact).not.toContainText("2027. 2. 16.");
  await page.getByRole("button", { name: "영향을 확인하고 저장" }).click();
  await expect(page).toHaveURL(new URL(trip, baseURL).href);
  // Let the redirect finish rendering the trip home before starting the next navigation.
  await expect(page.getByRole("heading", { name: "오타루 여행", level: 1 })).toBeVisible();
  await page.goto(`${trip}/itinerary?date=2027-02-22`);
  await expect(page.getByRole("region", { name: "날짜별 일정" }).getByRole("heading", { name: "운하 산책" })).toBeVisible();
  await expect(outside.getByRole("heading", { name: "사전 준비" })).toBeVisible();
  await page.getByRole("link", { name: "후보함", exact: true }).click();
  await expect(page.getByRole("heading", { name: "위치 미정 후보" })).toBeVisible();
});

test("M2 preserves failed form input, refuses stale overwrites, and blocks a different owner", async ({ page, context, browser }) => {
  const trip = await seedFiveDayTrip("저장 검증 여행");
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`${trip}/itinerary?date=2027-02-17`);
  await page.getByRole("link", { name: "일정 추가" }).click();
  await page.getByLabel("일정 이름").fill("테스트 저장 재시도");
  await page.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("저장하지 못했어요");
  await expect(page.getByLabel("일정 이름")).toHaveValue("테스트 저장 재시도");
  await page.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "테스트 저장 재시도" })).toHaveCount(1);
  await page.getByRole("link", { name: "테스트 저장 재시도 일정 수정" }).click();
  const old = await context.newPage();
  await old.goto(page.url());
  await old.getByLabel("일정 이름").fill("이전 탭 수정");
  await page.getByLabel("일정 이름").fill("먼저 저장한 일정");
  await page.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "먼저 저장한 일정" })).toBeVisible();
  await old.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(old.getByRole("main").getByRole("alert")).toContainText("다른 화면에서 변경됐어요");
  await expect(old.getByLabel("일정 이름")).toHaveValue("이전 탭 수정");
  await old.getByRole("link", { name: "최신 목록 보기" }).click();
  await expect(old.getByRole("heading", { name: "먼저 저장한 일정" })).toBeVisible();
  await old.close();

  const other = await browser.newPage();
  await other.goto(`${appUrl}/auth/confirm?type=email&token_hash=local-fixture-second`);
  await other.goto(`${appUrl}${trip}/itinerary`);
  await expect(other.getByRole("heading", { name: "여행을 찾을 수 없어요" })).toBeVisible();
  await other.close();

  await page.locator('summary[aria-label="먼저 저장한 일정 일정 메뉴"]').click();
  await page.getByRole("link", { name: "먼저 저장한 일정 일정 삭제" }).click();
  await page.getByRole("button", { name: "일정 삭제 확인" }).click();
  await expect(page.getByRole("heading", { name: "먼저 저장한 일정" })).toHaveCount(0);
});

const mapStyle = "https://tiles.openfreemap.org/styles/liberty";
const testStyle = { version: 8, sources: {}, layers: [{ id: "paper", type: "background", paint: { "background-color": "#e6ebe4" } }] };

test("M3 manually saves a Japanese place, shows a map pin and links or detaches multiple visits", async ({ page }) => {
  const trip = await seedFiveDayTrip("장소 탐색용 여행");
  if (process.env.PLAYWRIGHT_LIVE_MAP !== "1") {
    await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  }
  await page.addInitScript(() => {
    let calls = 0;
    Object.defineProperty(window, "kiokuLocationCalls", { get: () => calls });
    Object.defineProperty(navigator, "geolocation", { value: { getCurrentPosition: (_success: unknown, error: (value: {code:number}) => void) => {
      calls += 1;
      error({ code:1 });
    } } });
  });
  await page.setViewportSize({ width:320, height:780 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await page.getByRole("link", { name: "장소와 지도" }).click();
  await page.getByRole("link", { name: "장소 추가" }).click();
  await page.getByRole("searchbox", { name: "일본 장소 검색" }).fill("삿포로역");
  await expect(page.getByRole("main").getByText("이 서비스에서 장소 검색을 사용할 수 없어요.")).toBeVisible();
  await page.getByRole("button", { name:/직접 등록으로 계속/ }).click();
  await expect(page.getByLabel("장소 이름", { exact:true })).toHaveValue("삿포로역");
  await page.getByLabel("장소 이름", { exact:true }).fill("삿포로 테스트 장소");
  await page.getByLabel("주소", { exact:true }).fill("홋카이도 삿포로시");
  await page.getByText("좌표·다국어 이름·메모", { exact:true }).click();
  await page.getByLabel("일본어 이름").fill("札幌のテスト地点");
  await page.getByLabel("일본어 주소").fill("北海道札幌市中央区");
  await page.getByLabel("영어 이름").fill("Sapporo test location");
  await page.getByLabel("장소 메모").fill("테스트 메모");
  await page.getByLabel("위도", { exact:true }).fill("43.06");
  await page.getByRole("button", { name:"장소 저장" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("올바른 위도");
  await page.getByLabel("경도", { exact:true }).fill("141.35");
  await page.getByRole("button", { name:"장소 저장" }).click();
  const detail = page.getByRole("article", { name:"선택한 장소" });
  await expect(detail.getByText("北海道札幌市中央区")).toBeVisible();
  await expect(detail.getByText(/札幌のテスト地点.*Sapporo test location/)).toBeVisible();
  await expect(page.getByRole("button", { name: "목록", exact: true })).toHaveAttribute("aria-pressed", "true");
  await detail.getByRole("button", { name: "지도에서 보기" }).click();
  const pin = page.getByRole("button", { name:"지도 핀: 삿포로 테스트 장소" });
  await expect(pin).toBeVisible({ timeout:12000 });
  await pin.click();
  await expect(detail.getByRole("link", { name:"Google Maps 길찾기" })).toHaveAttribute("href", /destination=43\.06%2C141\.35/);
  await expect(page.getByRole("link", { name:"OpenFreeMap", exact:true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(await page.evaluate(() => Reflect.get(window, "kiokuLocationCalls"))).toBe(0);
  await page.getByRole("button", { name:"내 위치", exact:true }).click();
  await expect(page.getByText(/위치 권한이 허용되지 않았어요/)).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "kiokuLocationCalls"))).toBe(1);
  await page.getByRole("button", { name:"목록", exact:true }).click();
  await expect(page.getByRole("region", { name:"저장된 장소" }).getByRole("button", { name:/삿포로 테스트 장소/ })).toBeVisible();

  await page.setViewportSize({ width:1440, height:900 });
  const mapBounds = await page.getByRole("region", { name:"장소 지도" }).boundingBox();
  const listBounds = await page.getByRole("region", { name:"저장된 장소" }).boundingBox();
  expect(listBounds!.x + listBounds!.width).toBeLessThan(mapBounds!.x);

  for (const title of ["첫 방문", "둘째 방문"]) {
    await detail.getByRole("link", { name:"일정에 추가" }).click();
    await expect(page.getByLabel("연결할 장소").locator("option:checked")).toHaveText("삿포로 테스트 장소");
    await page.getByLabel("일정 이름").fill(title);
    await page.getByRole("button", { name:"일정 저장", exact:true }).click();
    await expect(page.getByRole("heading", { name:title })).toBeVisible();
    const visit = page.locator("[data-schedule-id]").filter({ has:page.getByRole("heading", { name:title }) });
    await visit.getByRole("button", { name:/삿포로 테스트 장소 지도에서 보기$/ }).click();
    await visit.getByRole("link", { name:"삿포로 테스트 장소 장소 상세" }).click();
    await expect(detail.getByRole("heading", { name:"삿포로 테스트 장소" })).toBeVisible();
  }
  await expect(page.getByLabel("장소를 볼 날짜")).toHaveValue("2027-02-17");
  await page.goto(`${trip}/itinerary?date=2027-02-17`);
  const firstVisit = page.locator("[data-schedule-id]").filter({ has:page.getByRole("heading", { name:"첫 방문" }) });
  const secondVisit = page.locator("[data-schedule-id]").filter({ has:page.getByRole("heading", { name:"둘째 방문" }) });
  await firstVisit.getByRole("link", { name:"첫 방문 일정 수정" }).click();
  await page.getByLabel("연결할 장소").selectOption("");
  await page.getByRole("button", { name:"일정 저장", exact:true }).click();
  await expect(firstVisit.getByRole("button", { name:/삿포로 테스트 장소/ })).toHaveCount(0);
  await expect(secondVisit.getByRole("button", { name:"방문 1 · 삿포로 테스트 장소 지도에서 보기" })).toBeVisible();
  await firstVisit.getByRole("link", { name:"첫 방문 일정 수정" }).click();
  await page.getByLabel("연결할 장소").selectOption({ label:"삿포로 테스트 장소" });
  await page.getByRole("button", { name:"일정 저장", exact:true }).click();
  await firstVisit.getByRole("button", { name:/삿포로 테스트 장소 지도에서 보기$/ }).click();
  await firstVisit.getByRole("link", { name:"삿포로 테스트 장소 장소 상세" }).click();
  await expect(detail.getByRole("heading", { name:"삿포로 테스트 장소" })).toBeVisible();
  await detail.getByRole("link", { name:"장소 삭제" }).click();
  await expect(page.getByText(/연결된 일정 2개의 장소 연결을 해제/)).toBeVisible();
  await page.getByRole("button", { name:"장소 삭제 확인" }).click();
  await expect(page.getByText("저장된 장소가 없어요.")).toBeVisible();
  await page.goto(`${trip}/itinerary?date=2027-02-17`);
  await expect(page.getByRole("heading", { name:"첫 방문" })).toBeVisible();
  await expect(page.getByRole("heading", { name:"둘째 방문" })).toBeVisible();
  await expect(page.getByRole("button", { name:/삿포로 테스트 장소/ })).toHaveCount(0);
  await expect(page.getByRole("region", { name:"이날의 지도" })).toContainText("이날 일정에 연결된 장소가 없어요.");
});

test("M3 debounces Japanese search, handles service errors and saves a selected result only on confirmation", async ({ page }) => {
  const trip = await seedFiveDayTrip("검색 테스트 여행");
  const queries:string[] = [];
  await page.route(mapStyle, (route) => route.fulfill({ json:testStyle, headers:{ "access-control-allow-origin":"*" } }));
  await page.route("**/api/places/search?**", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q") ?? "";
    queries.push(query);
    if (query === "검색 장애") return route.fulfill({ status:503, json:{ status:"unavailable" } });
    if (query === "검색 한도") return route.fulfill({ status:429, json:{ status:"limited" } });
    return route.fulfill({ json:{ status:"ok", results:[{
      id:"fixture-jp-sapporo", name:"札幌テスト駅", address:"北海道札幌市", latitude:43.068, longitude:141.35, language:"ja",
    }] } });
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`${trip}/map?mode=add`);
  const search = page.getByRole("searchbox", { name:"일본 장소 검색" });
  await search.fill("검색 장애");
  await expect(page.getByText(/장소 검색에 일시적인 문제가 있어요/)).toBeVisible();
  await search.fill("검색 한도");
  await expect(page.getByText(/검색 한도에 도달했어요/)).toBeVisible();
  await search.fill("札");
  await search.fill("札幌");
  await search.fill("札幌駅");
  await page.getByRole("button", { name:/札幌テスト駅/ }).click();
  expect(queries).toEqual(["검색 장애","검색 한도","札幌駅"]);
  await expect(page.getByLabel("장소 이름", { exact:true })).toHaveValue("札幌テスト駅");
  await expect(page.getByText(/Geoapify에서 가져온 장소/)).toBeVisible();
  await page.getByRole("button", { name:"장소 저장" }).click();
  const detail = page.getByRole("article", { name:"선택한 장소" });
  await expect(detail.getByRole("heading", { name:"札幌テスト駅" })).toBeVisible();
  await expect(detail.getByRole("link", { name:"Geoapify" })).toBeVisible();
  await detail.getByRole("link", { name:"장소 수정" }).click();
  await page.getByLabel("장소 이름", { exact:true }).fill("札幌テスト駅 北口");
  await page.getByRole("button", { name:"장소 저장" }).click();
  await expect(detail.getByRole("heading", { name:"札幌テスト駅 北口" })).toBeVisible();
});

test("M3 keeps the place list when the basemap fails and denies a different owner", async ({ page, browser }) => {
  const trip = await seedFiveDayTrip("폴백 여행");
  const id = trip.split("/").at(-1);
  await page.route(mapStyle, (route) => route.abort("failed"));
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`${trip}/map?mode=add`);
  await page.getByRole("button", { name:"직접 입력", exact:true }).click();
  await page.getByLabel("장소 이름", { exact:true }).fill("이름만 있는 장소");
  await page.getByRole("button", { name:"장소 저장" }).click();
  await expect(page.getByText(/지도를 불러오지 못했어요/)).toBeVisible({ timeout:12000 });
  const detail = page.getByRole("article", { name:"선택한 장소" });
  await expect(detail.getByRole("heading", { name:"이름만 있는 장소" })).toBeVisible();
  await expect(detail.getByText(/길찾기를 열려면 주소나 좌표/)).toBeVisible();
  await expect(detail.getByRole("link", { name:"Google Maps 길찾기" })).toHaveCount(0);
  const visitor = await browser.newPage();
  try {
    await visitor.goto(`${appUrl}/auth/confirm?type=email&token_hash=local-fixture-second`);
    await visitor.goto(`${appUrl}${trip}/map`);
    await expect(visitor.getByRole("heading", { name:"여행을 찾을 수 없어요" })).toBeVisible();
    const response = await visitor.request.get(`${appUrl}/api/places/search?tripId=${id}&q=Sapporo`);
    expect(response.status()).toBe(404);
  } finally { await visitor.close(); }
});

test("editorial home opens a keyboard-dismissable quick add without losing the date", async ({ page }) => {
  const trip = await seedFiveDayTrip("편집형 여행 수첩");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await expect(page.getByRole("region", { name: "여행 일정 한눈에 보기" })).toBeVisible();
  await page.getByRole("link", { name: "일정 보기", exact: true }).click();
  await page.getByRole("link", { name: "2027. 2. 19.", exact: true }).click();
  await page.getByRole("link", { name: "일정 추가", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "일정 추가" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "저장한 장소" }).click();
  await expect(dialog.getByText("저장한 장소가 없어요.")).toBeVisible();
  await dialog.getByRole("button", { name: "직접 입력" }).click();
  await dialog.getByRole("button", { name: "일정 저장" }).click();
  expect(await dialog.getByLabel("일정 이름").evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
  await dialog.getByLabel("일정 이름").fill("느긋한 산책");
  await dialog.getByRole("button", { name: "일정 저장" }).click();
  await expect(page.getByRole("heading", { name: "느긋한 산책" })).toBeVisible();
  await expect(page).toHaveURL(/date=2027-02-19$/);
  await page.getByRole("link", { name: "일정 추가", exact: true }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/date=2027-02-19$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.route("**/api/places/search?*", (route) => route.fulfill({ json: { status: "ok", results: [
    { id: "editorial-search-fixture", name: "삿포로역", address: "홋카이도 삿포로", latitude: 43.068, longitude: 141.35, language: "ko" },
  ] } }));
  await page.getByRole("link", { name: "일정 추가", exact: true }).click();
  await dialog.getByRole("button", { name: "장소 검색", exact: true }).click();
  await dialog.getByRole("searchbox", { name: "일본 장소 검색" }).fill("삿포로역");
  await dialog.getByRole("button", { name: /삿포로역/ }).click();
  await expect(dialog.getByText("검색한 장소 · 저장 후 연결")).toBeVisible();
  await expect(dialog.getByRole("searchbox")).toHaveCount(0);
  await expect(dialog.getByLabel("일정 이름")).toHaveValue("삿포로역");
  await dialog.getByLabel("일정 이름").fill("삿포로역에서 만나기");
  await dialog.getByRole("button", { name: "일정 저장" }).click();
  const visit = page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: "삿포로역에서 만나기" }) });
  await expect(visit.getByRole("button", { name: /삿포로역 (지도에서 보기|선택)$/ })).toBeVisible();
  const { rows: [saved] } = await asUser(database, ownerA, (tx) => tx.query(
    "select s.local_date::text, s.time_mode, p.display_name from itinerary_items s join trip_places p on p.id=s.place_id where s.title=$1",
    ["삿포로역에서 만나기"],
  ));
  expect(saved).toEqual({ local_date: "2027-02-19", time_mode: "UNSCHEDULED", display_name: "삿포로역" });
});

test("schedule search falls back to the typed name and keeps the draft without adding a place", async ({ page }) => {
  const trip = await seedFiveDayTrip("가상 일정 검색 복구");
  const tripId = trip.split("/").at(-1);
  await page.route("**/api/places/search?**", (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    return query === "도톤보리"
      ? route.fulfill({ status: 503, json: { status: "unavailable" } })
      : route.fulfill({ json: { status: "ok", results: [] } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip + "/itinerary?date=2027-02-19&mode=add");
  const dialog = page.getByRole("dialog", { name: "일정 추가" });
  await dialog.getByText("일정 상세 설정").click();
  await dialog.getByLabel("개인 메모").fill("가상 메모 유지");
  await dialog.getByRole("button", { name: "장소 검색", exact: true }).click();
  const search = dialog.getByRole("searchbox");
  await search.fill("도톤보리");
  await expect(dialog.getByText(/일시적인 문제가 있어요/)).toBeVisible();
  await dialog.getByRole("button", { name: /도톤보리.*이름으로 일정 추가/ }).click();
  await expect(dialog.getByLabel("일정 이름")).toBeFocused();
  await expect(dialog.getByLabel("일정 이름")).toHaveValue("도톤보리");
  await dialog.getByRole("button", { name: "장소 검색", exact: true }).click();
  await search.fill("도톤보리 야시장");
  await expect(dialog.getByText(/검색 결과가 없어요/)).toBeVisible();
  await dialog.getByRole("button", { name: /도톤보리 야시장.*이름으로 일정 추가/ }).click();
  await expect(dialog.getByLabel("일정 이름")).toHaveValue("도톤보리 야시장");
  await dialog.getByText("일정 상세 설정").click();
  await expect(dialog.getByLabel("일정 날짜")).toHaveValue("2027-02-19");
  await expect(dialog.getByLabel("개인 메모")).toHaveValue("가상 메모 유지");
  if (process.env.KIOKU_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/schedule-fallback-390.png`, animations: "disabled" });
  }
  await dialog.getByRole("button", { name: "일정 저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: "도톤보리 야시장" })).toBeVisible();
  const { rows } = await asUser(database, ownerA, (tx) => tx.query(
    "select place_id, local_date::text, private_note from itinerary_items where trip_id=$1 and title=$2", [tripId, "도톤보리 야시장"],
  ));
  expect(rows).toEqual([{ place_id: null, local_date: "2027-02-19", private_note: "가상 메모 유지" }]);
});

test("editorial desktop and mobile keep saved places and quick-add controls in reach", async ({ page }) => {
  const trip = await seedFiveDayTrip("삿포로 겨울 여행");
  const tripId = trip.split("/").at(-1);
  await asUser(database, ownerA, async (tx) => {
    await tx.query("update public.trips set traveler_count=2 where id=$1", [tripId]);
    const { rows: [park] } = await tx.query<{ id: string }>(
      "insert into public.trip_places (trip_id,display_name,address_text) values ($1,'오도리 공원','北海道札幌市中央区') returning id", [tripId],
    );
    await tx.query("insert into public.trip_places (trip_id,display_name) values ($1,'삿포로 TV 타워'),($1,'삿포로 맥주 박물관')", [tripId]);
    await tx.query(`insert into public.itinerary_items (trip_id,title,kind,local_date,time_mode,fixed_local_time,period,place_id)
      values ($1,'신치토세 공항 도착','MOVE','2027-02-17','FIXED','13:00',null,null),
      ($1,'오도리 공원 산책','PLACE','2027-02-17','PERIOD',null,'AFTERNOON',$2),
      ($1,'삿포로 TV 타워','PLACE','2027-02-17','UNSCHEDULED',null,null,null),
      ($1,'스프카레 먹기','NOTE','2027-02-17','PERIOD',null,'EVENING',null),
      ($1,'시내 둘러보기','NOTE','2027-02-18','UNSCHEDULED',null,null,null),
      ($1,'오타루 당일치기','NOTE','2027-02-19','UNSCHEDULED',null,null,null)`, [tripId, park.id]);
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  const capture = async (name: string) => {
    const directory = process.env.KIOKU_UI_SCREENSHOTS;
    if (directory) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
    }
  };
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await page.goto(trip);
    await expect(page.getByRole("heading", { name: "삿포로 겨울 여행" })).toBeVisible();
    await expect(page.locator(".editorial-stats")).toContainText("6개");
    await expect(page.locator(".editorial-stats")).toContainText("3개");
    const cover = await page.request.get("/kioku-winter-cover.webp");
    expect(cover.ok()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`home-${width}`);
    await page.getByRole("link", { name: "일정 보기", exact: true }).click();
    // The day map replaces the side summary: beside the schedule on desktop, collapsed above it on phones.
    await expect(page.getByRole("complementary", { name: "일정 장소 요약" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "이날의 지도" })).toBeVisible();
    await expect(page.getByRole("button", { name: "지도 펼치기" })).toBeVisible({ visible: width < 840 });
    await expect(page.getByRole("heading", { name: "오도리 공원 산책" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`itinerary-${width}`);
    await page.getByRole("link", { name: "일정 추가", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "일정 추가" });
    await dialog.getByRole("button", { name: "저장한 장소" }).click();
    await expect(dialog.getByRole("button", { name: "오도리 공원", exact: true })).toBeVisible();
    const bounds = (await dialog.boundingBox())!;
    if (width < 600) expect(Math.round(bounds.y + bounds.height)).toBe(844);
    await capture(`quick-add-${width}`);
    await dialog.getByRole("button", { name: "오도리 공원", exact: true }).click();
    await expect(dialog.getByText("저장한 장소 · 일정에 연결")).toBeVisible();
    await expect(dialog.getByRole("searchbox")).toHaveCount(0);
    await expect(dialog.getByLabel("일정 이름")).toHaveValue("오도리 공원");
    await capture(`quick-add-selected-${width}`);
    if (width < 600) {
      // Approximate an open on-screen keyboard by shrinking the visible viewport.
      await page.setViewportSize({ width, height: 480 });
      await dialog.getByLabel("일정 이름").focus();
      const save = dialog.getByRole("button", { name: "일정 저장" });
      await expect(save).toBeInViewport({ ratio: 1 });
      await capture(`quick-add-keyboard-${width}`);
      await page.setViewportSize({ width, height: 844 });
    }
    if (width === 320) {
      await dialog.getByRole("button", { name: "일정 저장" }).click();
      await expect(page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: "오도리 공원", exact: true }) })
        .getByRole("button", { name: /오도리 공원 선택$/ })).toBeVisible();
    } else {
      await dialog.getByRole("button", { name: "닫기" }).click();
      await expect(dialog).toHaveCount(0);
    }
  }
});

test("editorial places workspace keeps list, map and selection in sync on desktop and mobile", async ({ page }) => {
  test.setTimeout(90_000);
  const trip = await seedFiveDayTrip("삿포로 장소 수첩");
  const tripId = trip.split("/").at(-1);
  await asUser(database, ownerA, async (tx) => {
    const { rows } = await tx.query<{ id: string; display_name: string }>(`insert into public.trip_places
      (trip_id,display_name,address_text,address_ja,latitude,longitude,name_ja) values
      ($1,'오도리 공원','홋카이도 삿포로시 주오구','北海道札幌市中央区大通西',43.0606,141.3488,'大通公園'),
      ($1,'삿포로 TV 타워','홋카이도 삿포로시 주오구 오도리니시 1','北海道札幌市中央区大通西1',43.0611,141.3564,'さっぽろテレビ塔'),
      ($1,'오타루 운하','홋카이도 오타루시','北海道小樽市港町',43.199,140.994,'小樽運河'),
      ($1,'삿포로 맥주 박물관','홋카이도 삿포로시 히가시구',null,43.0715,141.3687,null),
      ($1,'수프카레 가게 후보',null,null,null,null,null) returning id, display_name`, [tripId]);
    const id = (name: string) => rows.find((row) => row.display_name === name)!.id;
    await tx.query(`insert into public.itinerary_items (trip_id,title,kind,local_date,time_mode,period,place_id) values
      ($1,'오도리 공원 아침 산책','PLACE','2027-02-17','PERIOD','MORNING',$2),
      ($1,'점심 후보','PLACE','2027-02-17','PERIOD','AFTERNOON',$5),
      ($1,'TV 타워 야경','PLACE','2027-02-17','PERIOD','EVENING',$3),
      ($1,'오도리 공원 재방문','PLACE','2027-02-17','UNSCHEDULED',null,$2),
      ($1,'오타루 당일치기','PLACE','2027-02-19','UNSCHEDULED',null,$4)`, [tripId, id("오도리 공원"), id("삿포로 TV 타워"), id("오타루 운하"), id("수프카레 가게 후보")]);
  });
  if (process.env.PLAYWRIGHT_LIVE_MAP !== "1") {
    await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  }
  await page.route("**/api/places/search?**", (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (query === "검색 장애") return route.fulfill({ status: 503, json: { status: "unavailable" } });
    return route.fulfill({ json: { status: "ok", results: [{ id: "fixture-clock-tower", name: "삿포로 시계탑",
      address: "北海道札幌市中央区北1条西2丁目", latitude: 43.0625, longitude: 141.3536, language: "ko" }] } });
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  const capture = async (name: string) => {
    const directory = process.env.KIOKU_UI_SCREENSHOTS;
    if (directory) {
      await page.evaluate(() => document.fonts.ready);
      if (process.env.PLAYWRIGHT_LIVE_MAP === "1") await page.waitForLoadState("networkidle").catch(() => {});
      await page.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
    }
  };
  const list = page.getByRole("region", { name: "저장된 장소" });
  const detail = page.getByRole("article", { name: "선택한 장소" });
  const pin = (name: string) => page.getByRole("button", { name: `지도 핀: ${name}` });
  const checkMapCredits = async () => {
    const sheet = (await detail.boundingBox())!;
    for (const name of ["OpenFreeMap", "© OpenMapTiles", "© OpenStreetMap"]) {
      const attribution = page.getByRole("link", { name, exact: true });
      await expect(attribution).toBeInViewport({ ratio: 1 });
      const credit = (await attribution.boundingBox())!;
      expect(credit.y + credit.height).toBeLessThanOrEqual(sheet.y);
      await attribution.click({ trial: true, timeout: 1500 });
    }
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${trip}/itinerary?date=2027-02-17`);
  await page.getByRole("navigation", { name: "일정 분류" }).getByRole("link", { name: "장소와 지도" }).click();
  await expect(page).toHaveURL(/map\?date=2027-02-17&filter=date$/);
  await expect(list.getByRole("button")).toHaveCount(3);
  await page.getByRole("checkbox", { name: "여행 동선 표시" }).check();
  const route = page.getByRole("region", { name: "날짜별 방문 순서" });
  await expect(route.getByRole("listitem")).toHaveText([
    /오도리 공원 아침 산책/, /점심 후보.*지도 핀 없음/, /TV 타워 야경/, /오도리 공원 재방문/,
  ]);
  await expect(route.getByText("4회 · 장소 3곳")).toBeVisible();
  await expect(pin("오도리 공원")).toHaveText("1", { timeout: 12000 });
  await expect(pin("삿포로 TV 타워")).toHaveText("3");
  await capture("places-day-route-1440");
  await page.getByRole("checkbox", { name: "여행 동선 표시" }).uncheck();
  await expect(route).toHaveCount(0);
  await list.getByRole("link", { name: "전체" }).click();
  await expect(list.getByRole("button")).toHaveCount(5);
  const unpinnedPlace = list.getByRole("button", { name: /수프카레 가게 후보/ });
  await expect(unpinnedPlace).toContainText("주소 미정");
  await expect(unpinnedPlace).toContainText("좌표 없음");
  await unpinnedPlace.click();
  await expect(detail.getByText("좌표가 없어 지도에 핀이 표시되지 않아요.")).toBeVisible();
  await expect(pin("수프카레 가게 후보")).toHaveCount(0);
  await detail.getByRole("button", { name: "선택 닫기" }).click();
  await expect(pin("오도리 공원")).toBeVisible({ timeout: 12000 });
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(4);
  await capture("places-1440");

  await list.getByRole("button", { name: /삿포로 TV 타워/ }).click();
  await expect(detail.getByRole("heading", { name: "삿포로 TV 타워" })).toBeVisible();
  await expect(detail.getByText("연결된 일정 1개")).toBeVisible();
  await expect(pin("삿포로 TV 타워")).toHaveAttribute("aria-pressed", "true");
  await capture("places-selected-1440");
  await pin("오도리 공원").click();
  await expect(list.getByRole("button", { name: /오도리 공원/ })).toHaveAttribute("aria-pressed", "true");
  await expect(detail.getByRole("heading", { name: "오도리 공원" })).toBeVisible();
  await page.getByRole("searchbox", { name: "저장된 장소 찾기" }).fill("운하");
  await expect(list.getByRole("button")).toHaveCount(1);
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(1);
  await expect(pin("오타루 운하")).toBeVisible();
  await expect(detail).toHaveCount(0);
  await page.getByRole("searchbox", { name: "저장된 장소 찾기" }).fill("없는 장소");
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(0);
  await expect(list.getByText("찾는 장소가 없어요.")).toBeVisible();
  await page.getByRole("searchbox", { name: "저장된 장소 찾기" }).fill("운하");
  await list.getByRole("button", { name: /오타루 운하/ }).click();
  await detail.getByRole("link", { name: "일정에 추가" }).click();
  const quick = page.getByRole("dialog", { name: "일정 추가" });
  await expect(quick.getByText("저장한 장소 · 일정에 연결")).toBeVisible();
  await quick.getByLabel("일정 이름").fill("운하 저녁 산책");
  await quick.getByRole("button", { name: "일정 저장" }).click();
  await expect(page).toHaveURL(/itinerary\?date=2027-02-17$/);
  await expect(page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: "운하 저녁 산책" }) })
    .getByRole("button", { name: /오타루 운하 지도에서 보기$/ })).toBeVisible();

  await page.goto(`${trip}/map?date=2027-02-17`);
  await page.getByRole("link", { name: "장소 추가" }).click();
  const add = page.getByRole("dialog", { name: "장소 추가" });
  await add.getByRole("searchbox", { name: "일본 장소 검색" }).fill("검색 장애");
  await expect(add.getByText(/장소 검색에 일시적인 문제가 있어요/)).toBeVisible();
  await capture("place-search-failed-1440");
  await add.getByRole("button", { name: /직접 등록으로 계속/ }).click();
  await expect(add.getByLabel("장소 이름", { exact: true })).toHaveValue("검색 장애");
  await add.getByRole("button", { name: "지도에서 위치 선택" }).click();
  const picker = add.getByRole("region", { name: "위치 선택 지도" });
  await expect(picker.locator('[data-map-state="ready"]')).toBeVisible({ timeout: 12000 });
  await picker.locator("canvas").click();
  await expect(picker.locator(".kioku-map-location")).toBeVisible();
  await add.getByText("Google Maps 링크에서 좌표 입력", { exact: true }).click();
  await add.getByRole("textbox", { name: "Google Maps 링크" }).fill("https://maps.app.goo.gl/test-link");
  await add.getByRole("button", { name: "좌표 적용" }).click();
  await expect(add.getByRole("alert")).toContainText("단축 링크");
  await add.getByRole("textbox", { name: "Google Maps 링크" }).fill("https://www.google.com/maps/search/?api=1&query=43.06%2C141.35");
  await add.getByRole("button", { name: "좌표 적용" }).click();
  await expect(add.getByText("위도 43.06 · 경도 141.35")).toBeVisible();
  await capture("place-location-picker-1440");
  await add.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(add).toHaveCount(0);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${trip}/map?date=2027-02-17`);
    await expect(page.getByRole("button", { name: "목록", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "장소 지도" })).toBeHidden();
    await expect(list.getByRole("button")).toHaveCount(5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`places-${width}`);
    await list.getByRole("button", { name: /오도리 공원/ }).click();
    await expect(detail).toBeInViewport();
    const tabs = (await page.getByRole("navigation", { name: "여행 바로가기" }).boundingBox())!;
    const sheet = (await detail.boundingBox())!;
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(tabs.y + 1);
    await detail.getByRole("button", { name: "지도에서 보기" }).click();
    await expect(list).toBeHidden();
    await expect(pin("오도리 공원")).toHaveAttribute("aria-pressed", "true", { timeout: 12000 });
    await expect(pin("오도리 공원")).toBeInViewport();
    const marker = (await pin("오도리 공원").boundingBox())!;
    expect(marker.y + marker.height).toBeLessThan((await detail.boundingBox())!.y);
    await checkMapCredits();
    await capture(`places-map-${width}`);
    await pin("삿포로 TV 타워").click();
    await expect(detail.getByRole("heading", { name: "삿포로 TV 타워" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.setViewportSize({ width, height: width === 320 ? 568 : 650 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await checkMapCredits();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${trip}/map?date=2027-02-17&filter=date&view=map`);
  await page.getByRole("searchbox", { name: "저장된 장소 찾기" }).fill("타워");
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(1, { timeout: 12000 });
  await pin("삿포로 TV 타워").click();
  await detail.getByRole("link", { name: "장소 수정" }).click();
  const edit = page.getByRole("dialog", { name: "장소 수정" });
  await edit.getByRole("button", { name: "장소 저장" }).click();
  await expect(edit).toHaveCount(0);
  await expect(page).toHaveURL(/date=2027-02-17&filter=date.*view=map&q=%ED%83%80%EC%9B%8C/);
  await expect(pin("삿포로 TV 타워")).toHaveAttribute("aria-pressed", "true");
  const selectedMarker = (await pin("삿포로 TV 타워").boundingBox())!;
  expect(selectedMarker.y + selectedMarker.height).toBeLessThan((await detail.boundingBox())!.y);
  await capture("places-filtered-map-390");
  await page.getByRole("button", { name: "목록", exact: true }).click();
  await expect(list).toBeVisible();
  await page.goBack();
  await expect(list).toBeHidden();
  await expect(page.getByRole("searchbox", { name: "저장된 장소 찾기" })).toHaveValue("타워");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${trip}/map?date=2027-02-17&view=map`);
  await page.getByRole("link", { name: "장소 추가" }).click();
  await add.getByRole("searchbox", { name: "일본 장소 검색" }).fill("시계탑");
  await add.getByRole("button", { name: /삿포로 시계탑/ }).click();
  await expect(add.getByText("검색한 장소 · Geoapify")).toBeVisible();
  await expect(add.getByRole("button", { name: "장소 저장" })).toBeInViewport();
  await capture("place-add-390");
  await add.getByRole("button", { name: "장소 저장" }).click();
  await expect(detail.getByRole("heading", { name: "삿포로 시계탑" })).toBeVisible();
  await expect(pin("삿포로 시계탑")).toHaveAttribute("aria-pressed", "true", { timeout: 12000 });
  await detail.getByRole("link", { name: "일정에 추가" }).click();
  await expect(page.getByRole("dialog", { name: "일정 추가" }).getByLabel("일정 이름")).toHaveValue("삿포로 시계탑");

  await page.unroute(mapStyle);
  await page.route(mapStyle, (route) => route.abort("failed"));
  await page.goto(`${trip}/map?date=2027-02-17`);
  await page.getByRole("button", { name: "지도", exact: true }).click();
  await expect(page.getByText(/지도를 불러오지 못했어요/)).toBeVisible({ timeout: 12000 });
  const retry = (await page.getByRole("button", { name: "지도 다시 불러오기" }).boundingBox())!;
  expect(retry.y + retry.height).toBeLessThanOrEqual((await page.getByRole("navigation", { name: "여행 바로가기" }).boundingBox())!.y);
  await capture("places-map-failed-390");
  await page.getByRole("button", { name: "목록", exact: true }).click();
  await expect(list.getByRole("button")).toHaveCount(6);
});

test("editorial map lets users select places with overlapping pins", async ({ page }) => {
  const trip = await seedFiveDayTrip("가까운 장소 수첩");
  await asUser(database, ownerA, (tx) => tx.query(`insert into public.trip_places
    (trip_id,display_name,latitude,longitude) values
    ($1,'공원 입구',43.0606,141.3488), ($1,'공원 안내소',43.0606,141.3488)`, [trip.split("/").at(-1)]));
  await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");

  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${trip}/map`);
    if (width < 840) await page.getByRole("button", { name: "지도", exact: true }).click();
    const markers = page.locator(".kioku-map-pin");
    await expect(markers).toHaveCount(2, { timeout: 12000 });
    await markers.last().click();

    const detail = page.getByRole("article", { name: "선택한 장소" });
    const nearby = detail.getByRole("group", { name: "가까운 지도 핀" });
    for (const name of ["공원 입구", "공원 안내소"]) {
      await nearby.getByRole("button", { name: new RegExp(name) }).click({ timeout: 2500 });
      await expect(detail.getByRole("heading", { name })).toBeVisible();
      await expect(page.getByRole("button", { name: `지도 핀: ${name}` })).toHaveAttribute("aria-pressed", "true");
    }
  }
});

test("M4 creates and edits flight, stay and tour cards with owner-only details", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const trip = await seedFiveDayTrip("북해도 겨울 수첩");
  const list = trip + "/bookings?date=2027-02-17";
  const dialog = page.getByRole("dialog");
  const add = async (kind: string) => {
    await page.getByRole("link", { name: "예약 추가", exact: true }).click();
    await dialog.getByRole("button", { name: kind, exact: true }).click();
  };
  const edit = async () => dialog.getByRole("link", { name: "예약 수정" }).click();
  const save = async (title: string) => {
    await dialog.getByRole("button", { name: "예약 저장" }).click();
    await expect(page.getByRole("dialog", { name: title, exact: true })).toBeVisible();
  };
  const close = async () => {
    await dialog.getByRole("button", { name: "닫기" }).click();
    await expect(dialog).toHaveCount(0);
  };
  const capture = async (name: string) => {
    const folder = process.env.KIOKU_UI_SCREENSHOTS;
    if (!folder) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: folder + "/" + name + ".png", animations: "disabled" });
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(list);
  await expect(page.getByRole("heading", { name: "예약 정보 미등록" })).toBeVisible();
  await add("항공");
  await dialog.getByLabel("항공 예약 이름").fill("홋카이도 왕복 항공");
  const first = dialog.getByRole("region", { name: "1구간" });
  await first.getByLabel("출발 공항 코드").fill("PUS");
  await first.getByLabel("도착 공항 코드").fill("CTS");
  await first.getByText("항공편 · 현지 날짜와 시각").click();
  await first.getByLabel("출발 현지 날짜").fill("2027-02-17");
  await first.getByLabel("출발 공항 시간대").fill("Asia/Seoul");
  await dialog.getByRole("button", { name: "항공 구간 추가" }).click();
  const second = dialog.getByRole("region", { name: "2구간" });
  await second.getByLabel("출발 공항 코드").fill("CTS");
  await second.getByLabel("도착 공항 코드").fill("PUS");
  await second.getByText("항공편 · 현지 날짜와 시각").click();
  await second.getByLabel("편명").fill("TEST42");
  await second.getByLabel("출발 현지 날짜").fill("2027-02-21");
  await second.getByLabel("출발 현지 시각").fill("12:30");
  await second.getByLabel("출발 공항 시간대").fill("Asia/Tokyo");
  await second.getByLabel("도착 현지 시각").fill("15:25");
  await dialog.getByText("비공개 정보", { exact: true }).click();
  await dialog.getByLabel("개인 메모").fill("synthetic private marker for assertions");
  await save("홋카이도 왕복 항공");
  await expect(dialog.getByText("예약 필요", { exact: true })).toBeVisible();
  await expect(dialog.getByText("시각 미입력", { exact: true })).toHaveCount(2);
  await expect(dialog.getByText("12:30", { exact: true })).toBeVisible();
  await expect(dialog.getByText("15:25", { exact: true })).toBeVisible();
  await expect(dialog.getByText("TEST42")).toBeVisible();
  const privateDetail = page.url();
  await expect(dialog.getByText("synthetic private marker for assertions")).toBeHidden();
  await dialog.getByText("비공개 정보", { exact: true }).click();
  await expect(dialog.getByText("synthetic private marker for assertions")).toBeVisible();
  await edit();
  await dialog.getByLabel("예약 상태").selectOption("CONFIRMED");
  await save("홋카이도 왕복 항공");
  await expect(dialog.getByText("예약 완료", { exact: true })).toBeVisible();
  await close();

  await add("숙소");
  await dialog.getByLabel("숙소명").fill("가상 삿포로 호텔");
  await dialog.getByLabel("숙소 주소").fill("北海道札幌市中央区");
  await dialog.getByLabel("체크인 날짜").fill("2027-02-17");
  await dialog.getByLabel("체크아웃 날짜").fill("2027-02-21");
  await dialog.getByText("체크인·체크아웃 시각과 인원").click();
  await dialog.getByLabel("체크인 시각").fill("15:00");
  await dialog.getByLabel("체크아웃 시각").fill("11:00");
  await dialog.getByLabel("예약 상태").selectOption("CONFIRMED");
  await save("가상 삿포로 호텔");
  await edit();
  await dialog.getByText("체크인·체크아웃 시각과 인원").click();
  await expect(dialog.getByLabel("체크인 날짜")).toHaveValue("2027-02-17");
  await expect(dialog.getByLabel("체크아웃 날짜")).toHaveValue("2027-02-21");
  await expect(dialog.getByLabel("체크아웃 시각")).toHaveValue("11:00");
  await dialog.getByLabel("체크아웃 시각").fill("10:30");
  await save("가상 삿포로 호텔");
  await expect(dialog.getByText("15:00", { exact: true })).toBeVisible();
  await expect(dialog.getByText("10:30", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Google Maps 길찾기" })).toBeVisible();
  await capture("m4-desktop-detail-1440");
  await close();

  await page.setViewportSize({ width: 390, height: 844 });
  await add("투어");
  await dialog.getByLabel("투어명").fill("비에이 설경 산책");
  await dialog.getByLabel("투어 날짜").fill("2027-02-18");
  await dialog.getByLabel("집합 장소").fill("가상 안내소");
  await dialog.getByText("시작·집합 시각과 주소").click();
  await dialog.getByLabel("투어 시작 시각").fill("09:30");
  await dialog.getByLabel("집합 시각").fill("08:15");
  await save("비에이 설경 산책");
  await edit();
  await dialog.getByText("시작·집합 시각과 주소").click();
  await expect(dialog.getByLabel("투어 시작 시각")).toHaveValue("09:30");
  await dialog.getByLabel("집합 시각").fill("08:45");
  await dialog.getByLabel("예약 상태").selectOption("PENDING");
  await dialog.getByRole("heading", { name: "예약 수정" }).click();
  await capture("m4-mobile-editor-390");
  await save("비에이 설경 산책");
  await expect(dialog.getByText("09:30", { exact: true })).toBeVisible();
  await expect(dialog.getByText("08:45", { exact: true })).toBeVisible();
  await expect(dialog.getByText("예약 진행 중", { exact: true })).toBeVisible();
  await capture("m4-mobile-detail-390");
  await close();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await expect(page.getByRole("article")).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture("m4-bookings-" + width);
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await page.getByRole("navigation", { name: "예약 유형으로 이동" }).getByRole("link", { name: "투어" }).click();
  await expect(page.getByRole("heading", { name: "투어", exact: true })).toBeInViewport();
  expect(await page.content()).not.toContain("synthetic private marker for assertions");
  await page.goto(trip);
  await expect(page.getByRole("region", { name: "예약 한눈에 보기" }).getByText("가상 삿포로 호텔")).toBeVisible();
  expect(await page.content()).not.toContain("synthetic private marker for assertions");
  const other = await browser.newPage();
  try {
    await other.goto(appUrl + "/auth/confirm?type=email&token_hash=local-fixture-second");
    await other.goto(privateDetail);
    await expect(other.getByRole("heading", { name: "여행을 찾을 수 없어요" })).toBeVisible();
    expect(await other.content()).not.toContain("synthetic private marker for assertions");
  } finally { await other.close(); }
});

test("M4 links and detaches schedules without overwriting the itinerary or deleting the booking", async ({ page }) => {
  test.setTimeout(90_000);
  const trip = await seedFiveDayTrip("예약과 일정 수첩");
  const tripId = trip.split("/").at(-1);
  const { rows: [booking] } = await asUser(database, ownerA, (tx) =>
    tx.query<{ id: string }>("insert into public.bookings (trip_id,kind,title,status) values ($1,'TOUR','가상 투어','NEEDS_BOOKING') returning id", [tripId]));
  const detailUrl = trip + "/bookings?date=2027-02-18&mode=view&id=" + booking.id;
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(detailUrl);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("link", { name: "일정에 추가" }).click();
  await expect(dialog.getByText("연결된 예약 · 가상 투어")).toBeVisible();
  await dialog.getByLabel("일정 이름").fill("투어 전 만남");
  await dialog.getByText("일정 상세 설정").click();
  await dialog.getByLabel("일정 시간").selectOption("FIXED");
  await dialog.getByLabel("일본 현지 시각").fill("08:30");
  await dialog.getByRole("button", { name: "일정 저장" }).click();
  const entry = page.locator("[data-schedule-id]").filter({ hasText: "투어 전 만남" });
  await expect(entry.getByRole("link", { name: "예약 · 가상 투어" })).toBeVisible();
  await expect(entry.getByText("예약 필요", { exact: true })).toBeVisible();
  await expect(entry.getByText("08:30", { exact: true })).toBeVisible();
  await entry.getByRole("link", { name: "투어 전 만남 일정 수정" }).click();
  await page.getByLabel("연결할 예약").selectOption("");
  await page.getByRole("button", { name: "일정 저장" }).click();
  await expect(entry.getByRole("link", { name: "예약 · 가상 투어" })).toHaveCount(0);
  await expect(entry.getByText("08:30", { exact: true })).toBeVisible();
  await entry.getByRole("link", { name: "투어 전 만남 일정 수정" }).click();
  await page.getByLabel("연결할 예약").selectOption(booking.id);
  await page.getByRole("button", { name: "일정 저장" }).click();
  await entry.getByRole("link", { name: "예약 · 가상 투어" }).click();
  await dialog.getByRole("link", { name: "예약 수정" }).click();
  await expect(dialog.getByText("투어 전 만남")).toBeVisible();
  await dialog.getByLabel("예약 상태").selectOption("CANCELLED");
  await dialog.getByRole("button", { name: "예약 저장" }).click();
  await expect(dialog.getByText("취소됨")).toBeVisible();
  await dialog.getByRole("link", { name: "예약 삭제" }).click();
  await expect(dialog.getByText("연결된 일정 1개")).toBeVisible();
  await expect(dialog.getByText("투어 전 만남")).toBeVisible();
  await dialog.getByRole("button", { name: "예약 삭제 확인" }).click();
  await expect(page.getByRole("heading", { name: "예약 정보 미등록" })).toBeVisible();
  await page.goto(trip + "/itinerary?date=2027-02-18");
  await expect(entry.getByText("08:30", { exact: true })).toBeVisible();
  await expect(entry.getByRole("link", { name: "예약 · 가상 투어" })).toHaveCount(0);
});

test("M5 shares only the permitted itinerary, map and bookings and rechecks each request", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const trip = await seedFiveDayTrip("삿포로 동행 수첩");
  const tripId = trip.split("/").at(-1);
  const otherTrip = await seedFiveDayTrip("공유되지 않은 별도 여행");
  await asUser(database, ownerA, async (tx) => {
    const { rows: [place] } = await tx.query<{ id: string }>("insert into public.trip_places (trip_id,display_name,address_text,latitude,longitude,notes) values ($1,'오도리 공원','北海道札幌市中央区大通西',43.0606,141.3488,'PRIVATE_PLACE_MARKER') returning id", [tripId]);
    await tx.query("insert into public.itinerary_items (trip_id,title,local_date,place_id,shared_note,private_note) values ($1,'공원 산책','2027-02-17',$2,'공유 약속 메모','PRIVATE_SCHEDULE_MARKER'),($1,'아침 산책','2027-02-18',null,null,null),($1,'자유 일정','2027-02-20',null,null,null)", [tripId, place.id]);
    await tx.query("select public.save_booking($1,$2,null,$3)", [tripId, randomUUID(), {
      kind: "STAY", title: "가상 삿포로 호텔", status: "CONFIRMED", detail: {
        address_text: "札幌市中央区", check_in_local_date: "2027-02-17", check_in_local_time: "15:00",
      }, shared_note: "호텔 공유 메모", private: { confirmation_reference: "PRIVATE_REFERENCE_MARKER",
        private_note: "PRIVATE_BOOKING_MARKER", amount: 98654321, currency: "JPY" },
    }]);
  });
  const screenshot = async (tab: typeof page, name: string) => {
    if (!process.env.KIOKU_UI_SCREENSHOTS) return;
    await tab.evaluate(() => document.fonts.ready);
    await tab.screenshot({ path: process.env.KIOKU_UI_SCREENSHOTS + "/" + name + ".png", animations: "disabled" });
  };
  const openLink = async () => {
    await page.getByRole("button", { name: "링크 확인" }).click();
    const input = page.getByRole("textbox", { name: "동행자 공유 링크" });
    await expect(input).toBeVisible();
    const value = await input.inputValue();
    expect(new URL(value).pathname.startsWith("/s/")).toBe(true);
    return value;
  };
  const apiFor = (url: string) => appUrl + "/api/shared/" + new URL(url).pathname.split("/").at(-1);
  page.on("dialog", (dialog) => dialog.accept());
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(trip);
  await page.getByRole("link", { name: "여행 공유" }).click();
  await expect(page.getByText("공유 꺼짐", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "동행자 화면 미리보기" }).click();
  await expect(page.getByRole("heading", { name: "삿포로 동행 수첩" })).toBeVisible();
  await page.getByRole("link", { name: "공유 설정", exact: true }).click();
  await page.getByRole("button", { name: "링크 공유 켜기" }).click();
  await expect(page.getByText("공유 중", { exact: true })).toBeVisible();
  await screenshot(page, "m5-owner-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, "m5-owner-390");
  const link = await openLink();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: appUrl });
  await page.getByRole("button", { name: "링크 복사" }).click();
  await expect(page.getByText("링크를 복사했어요.")).toBeVisible();
  expect((await page.evaluate(() => navigator.clipboard.readText())) === link).toBe(true);
  await page.reload();
  expect((await openLink()) === link).toBe(true);

  const guest = await browser.newPage();
  try {
    let mapSeen = false;
    let mapHasReferer = false;
    await guest.route(mapStyle, (route) => {
      mapSeen = true;
      mapHasReferer ||= Boolean(route.request().headers().referer);
      return process.env.PLAYWRIGHT_LIVE_MAP === "1" ? route.continue() :
        route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } });
    });
    const response = (await guest.goto(link))!;
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    expect(response.headers()["x-robots-tag"]).toContain("noindex");
    await expect(guest.getByRole("heading", { name: "공원 산책" })).toBeVisible();
    await expect(guest.getByRole("heading", { name: "가상 삿포로 호텔" })).toBeVisible();
    await expect(guest.getByRole("button", { name: "지도 핀: 오도리 공원" })).toBeVisible({ timeout: 12000 });
    expect(mapSeen).toBe(true);
    expect(mapHasReferer).toBe(false);
    const directions = guest.getByRole("link", { name: "Google Maps 길찾기" }).first();
    await expect(directions).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(guest.getByText("공유 약속 메모")).toHaveCount(0);
    await expect(guest.getByRole("link", { name: /수정|삭제|로그인/ })).toHaveCount(0);
    const api = await guest.request.get(apiFor(link));
    expect(api.status()).toBe(200);
    expect(api.headers()["cache-control"]).toContain("no-store");
    expect(await api.text()).not.toMatch(/PRIVATE_|98654321|공유되지 않은 별도 여행|encryptedToken|token_hash|owner_id/);
    expect(await guest.content()).not.toMatch(/PRIVATE_|98654321|공유되지 않은 별도 여행/);
    expect((await guest.request.post(apiFor(link), { data: {} })).status()).toBe(405);
    const fragment = await browser.newPage({ viewport: { width: 320, height: 844 }, hasTouch: true });
    const token = new URL(link).pathname.split("/").at(-1)!;
    const fragmentOrigin = appUrl + "/s";
    const fragmentResponse = fragment.waitForResponse((reply) =>
      reply.url() === appUrl + "/api/shared" && reply.request().method() === "POST");
    await fragment.goto(fragmentOrigin + "#" + token);
    expect((await fragmentResponse).status()).toBe(200);
    await expect(fragment.getByRole("heading", { name: "공원 산책" })).toBeVisible();
    const placesShortcut = fragment.getByRole("navigation", { name: "공유 여행 바로가기" }).getByRole("button", { name: "장소" });
    await placesShortcut.focus();
    await placesShortcut.press("Enter");
    await expect(fragment.getByRole("heading", { name: "장소와 지도" })).toBeFocused();
    expect(new URL(fragment.url()).hash === "#" + token).toBe(true);
    const fragmentDays = fragment.getByRole("navigation", { name: "공유 일정 날짜" });
    await expect(fragmentDays.getByRole("link")).toHaveCount(5);
    await fragmentDays.getByRole("link", { name: /Day 4/ }).tap();
    const flexibleEntry = fragment.getByRole("listitem").filter({ has: fragment.getByRole("heading", { name: "자유 일정" }) });
    await expect(flexibleEntry.getByText("시간 미정")).toBeVisible();
    await expect(fragment.getByRole("region", { name: "이날 방문 장소" })).toContainText("이 날짜에 일정과 연결된 장소가 없어요.");
    expect(await fragment.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await fragmentDays.getByRole("link", { name: /Day 5/ }).tap();
    await expect(fragment.getByText("이 날짜에 공유된 일정이 없어요.")).toBeVisible();
    await fragmentDays.getByRole("link", { name: /Day 2/ }).tap();
    await expect(fragment.getByRole("heading", { name: "아침 산책" })).toBeVisible();
    expect((await guest.request.get(appUrl + otherTrip, { maxRedirects: 0 })).status()).toBe(307);
    for (const width of [1440, 390, 320]) {
      await guest.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await screenshot(guest, "m5-shared-" + width);
    }
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.getByRole("navigation", { name: "공유 여행 바로가기" }).getByRole("link", { name: "장소" }).click();
    await expect(guest.getByRole("button", { name: "지도 핀: 오도리 공원" })).toBeInViewport();
    await screenshot(guest, "m5-map-390");
    await guest.setViewportSize({ width: 320, height: 844 });
    await guest.getByRole("navigation", { name: "공유 일정 날짜" }).getByRole("link", { name: /2027\. 2\. 18\./ }).click();
    await expect(guest.getByRole("heading", { name: "아침 산책" })).toBeVisible();
    await expect(guest.getByRole("heading", { name: "공원 산책" })).toHaveCount(0);
    await screenshot(guest, "m5-day-320");

    await page.getByLabel("항공·숙소·투어 일정").uncheck();
    await page.getByLabel("공유용 메모").check();
    await page.getByRole("button", { name: "공유 설정 저장" }).click();
    await expect(page.getByText("공유 설정을 저장했어요.")).toBeVisible();
    const changed = await (await guest.request.get(apiFor(link))).json();
    expect(changed.bookings).toBeNull();
    expect(changed.schedule[0].note).toBe("공유 약속 메모");
    await page.getByLabel("만료일 (일본 현지 날짜)").fill("2099-04-18");
    await page.getByRole("button", { name: "새 링크 발급", exact: true }).click();
    await page.getByRole("button", { name: "새 링크 발급 확인" }).click();
    await expect(page.getByText("공유 링크를 발급했어요.")).toBeVisible();
    await expect(page.getByLabel("만료일 (일본 현지 날짜)")).toHaveValue("2099-04-18");
    const rotated = await openLink();
    expect(rotated !== link).toBe(true);
    expect((await guest.request.get(apiFor(link))).status()).toBe(404);
    // Replacing only the fragment leaves the current document mounted in Chrome.
    const rotatedToken = new URL(rotated).pathname.split("/").at(-1)!;
    const rotatedResponse = fragment.waitForResponse((reply) =>
      reply.url() === appUrl + "/api/shared" && reply.request().method() === "POST");
    await fragment.evaluate((value) => { location.hash = value; }, rotatedToken);
    expect((await rotatedResponse).status()).toBe(200);
    await expect(fragment.getByRole("heading", { name: "아침 산책" })).toBeVisible();
    await expect(fragment.getByRole("heading", { name: "예약 일정" })).toHaveCount(0);
    await fragment.goBack();
    await expect(fragment.getByRole("heading", { name: "공유 링크를 열 수 없어요" })).toBeVisible();
    await fragment.close();
    await guest.reload();
    await expect(guest.getByRole("heading", { name: "공유 링크를 열 수 없어요" })).toBeVisible();
    expect((await guest.request.get(apiFor(rotated))).status()).toBe(200);
    await page.getByRole("button", { name: "공유 중지", exact: true }).click();
    await page.getByRole("button", { name: "공유 중지 확인" }).click();
    await expect(page.getByText("공유 꺼짐", { exact: true })).toBeVisible();
    expect((await guest.request.get(apiFor(rotated))).status()).toBe(404);
    await page.getByRole("button", { name: "링크 공유 켜기" }).click();
    const expiring = await openLink();
    await database.query("update kioku_private.trip_share_links set expires_at=now() - interval '1 second' where trip_id=$1", [tripId]);
    expect((await guest.request.get(apiFor(expiring))).status()).toBe(404);
    await page.reload();
    await expect(page.getByText("링크 만료", { exact: true })).toBeVisible();
  } finally { await guest.close(); }
});

test("companion navigation keeps the latest guide after a delayed response and rechecks on restored pages", async ({ page }) => {
  const [first, delayed, latest] = Array.from({ length: 3 }, () => randomBytes(32).toString("base64url"));
  const titles = new Map([[first, "첫 가상 수첩"], [delayed, "느린 가상 수첩"], [latest, "현재 가상 수첩"]]);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  let restoredStatus = 200;
  await page.route("**/api/shared", async (route) => {
    const id = route.request().postData() ?? "";
    if (id === delayed) {
      started.resolve();
      await release.promise;
    }
    try {
      await route.fulfill({ status: id === latest ? restoredStatus : 200, json: {
        title: titles.get(id), destination: "가상 목적지", startDate: null, endDate: null, places: [], schedule: [], bookings: null,
      } });
    } catch (error) {
      if (id !== delayed) throw error;
    } finally {
      if (id === delayed) ended.resolve();
    }
  });
  try {
    await page.goto(`/s#${first}`);
    await expect(page.getByRole("heading", { name: "첫 가상 수첩" })).toBeVisible();
    await page.evaluate((id) => { location.hash = id; }, delayed);
    await started.promise;
    await expect(page.getByRole("heading", { name: "첫 가상 수첩" })).toHaveCount(0);
    await page.evaluate((id) => { location.hash = id; }, latest);
    await expect(page.getByRole("heading", { name: "현재 가상 수첩" })).toBeVisible();
    release.resolve();
    await ended.promise;
    await expect(page.getByRole("heading", { name: "느린 가상 수첩" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "현재 가상 수첩" })).toBeVisible();

    restoredStatus = 503;
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
    await expect(page.getByRole("heading", { name: "공유 여행을 불러오지 못했어요" })).toBeVisible();
    restoredStatus = 404;
    await page.getByRole("button", { name: "다시 불러오기" }).click();
    await expect(page.getByRole("heading", { name: "공유 링크를 열 수 없어요" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "현재 가상 수첩" })).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

test("day itinerary map links the Otaru day schedule and its pins on desktop and mobile", async ({ page }) => {
  test.setTimeout(150_000);
  const { trip, places } = await seedOtaruTrip();
  if (process.env.PLAYWRIGHT_LIVE_MAP !== "1") {
    await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  }
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  const capture = async (name: string) => {
    const directory = process.env.KIOKU_UI_SCREENSHOTS;
    if (!directory) return;
    await page.evaluate(() => document.fonts.ready);
    if (process.env.PLAYWRIGHT_LIVE_MAP === "1") await page.waitForLoadState("networkidle").catch(() => {});
    await page.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
  };
  const dayMap = page.getByRole("region", { name: "이날의 지도" });
  const canvas = page.getByRole("region", { name: "장소 지도" });
  const viewport = canvas.locator(".place-map-viewport");
  const pin = (name: string) => page.getByRole("button", { name: `지도 핀: ${name}` });
  const row = (title: string) => page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  const zoom = async () => Number(await viewport.getAttribute("data-map-zoom"));
  const inside = async (marker: ReturnType<typeof pin>) => {
    const frame = (await viewport.boundingBox())!;
    const box = await marker.boundingBox();
    return Boolean(box && box.x >= frame.x && box.y >= frame.y && box.x + box.width <= frame.x + frame.width && box.y + box.height <= frame.y + frame.height);
  };
  const drag = async (dx: number, dy: number) => {
    const frame = (await viewport.boundingBox())!;
    const x = frame.x + frame.width / 2;
    const y = frame.y + frame.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 10 });
    await page.mouse.up();
  };
  const located = ["삼각시장", "오타루 오르골당 본관", "오타루 운하"];
  // Where a pin sits inside the map frame; the page itself may scroll around the sticky map.
  const offset = async (marker: ReturnType<typeof pin>) => {
    const [frame, box] = [(await viewport.boundingBox())!, (await marker.boundingBox())!];
    return [Math.round(box.x - frame.x), Math.round(box.y - frame.y)];
  };

  // Desktop: the timeline on the left and the day's map on the right, framed without any manual zoom.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${trip}/itinerary?date=2027-02-19`);
  await expect(dayMap).toBeVisible();
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(3, { timeout: 12000 });
  await expect(viewport).toHaveAttribute("data-map-zoom", /\d/);
  for (const [name, number] of [["삼각시장", "2"], ["오타루 오르골당 본관", "5"], ["오타루 운하", "7"]]) {
    await expect(pin(name)).toHaveText(number);
    expect(await inside(pin(name))).toBe(true);
  }
  expect(await zoom()).toBeGreaterThan(13);
  const listBox = (await page.locator(".editorial-timeline-column").boundingBox())!;
  expect(listBox.x + listBox.width).toBeLessThan((await dayMap.boundingBox())!.x);
  await expect(dayMap).toContainText("지도 핀 3곳 · 위치 미등록 일정 4개");
  await expect(dayMap).toContainText("핀 번호는 이날 방문 순서예요.");
  await expect(row("삼각시장 아침 해산물").getByRole("button", { name: "방문 2 · 삼각시장 지도에서 보기" })).toBeVisible();
  await expect(row("오르골당 본관").locator(".place-number")).toHaveText("5");
  await expect(page.getByText("좌표 없음", { exact: true })).toHaveCount(4);
  await expect(row("삿포로로 돌아가기").locator(".place-number")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
  await capture("day-map-otaru-1440");

  // Hover and keyboard focus outline a pin without moving the map.
  const before = await offset(pin("오타루 오르골당 본관"));
  const zoomBefore = await zoom();
  await row("오르골당 본관").getByRole("heading").hover();
  await expect(pin("오타루 오르골당 본관")).toHaveAttribute("data-highlighted", "");
  await expect(row("오르골당 본관")).toHaveAttribute("data-map-highlighted", "true");
  expect(await offset(pin("오타루 오르골당 본관"))).toEqual(before);
  expect(await zoom()).toBe(zoomBefore);
  await page.mouse.move(5, 5);
  await expect(pin("오타루 오르골당 본관")).not.toHaveAttribute("data-highlighted", "");
  await row("오타루 운하 야경").getByRole("button", { name: /오타루 운하 지도에서 보기$/ }).focus();
  await expect(pin("오타루 운하")).toHaveAttribute("data-highlighted", "");
  await expect(pin("오타루 오르골당 본관")).not.toHaveAttribute("data-highlighted", "");

  // Selecting a row selects its pin and offers directions and the place detail in the list.
  await row("삼각시장 아침 해산물").getByRole("heading").click();
  await expect(pin("삼각시장")).toHaveAttribute("aria-pressed", "true");
  await expect(row("삼각시장 아침 해산물")).toHaveAttribute("data-map-selected", "true");
  await expect(row("삼각시장 아침 해산물").getByRole("link", { name: "삼각시장 Google Maps 길찾기" }))
    .toHaveAttribute("href", /destination=43\.19768%2C140\.99446/);
  await expect(row("삼각시장 아침 해산물").getByRole("link", { name: "삼각시장 장소 상세" }))
    .toHaveAttribute("href", new RegExp(`/map\\?date=2027-02-19&filter=date&place=${places["삼각시장"]}$`));
  await expect(row("오르골당 본관").getByRole("link", { name: /길찾기/ })).toHaveCount(0);
  await capture("day-map-selected-1440");

  // A pin outside the view is brought back without changing the zoom the user chose.
  await canvas.getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(zoom).toBeGreaterThan(zoomBefore + 0.9);
  await drag(420, 0);
  await expect.poll(() => inside(pin("오타루 오르골당 본관"))).toBe(false);
  const zoomedIn = await zoom();
  await row("오르골당 본관").getByRole("heading").click();
  await expect(pin("오타루 오르골당 본관")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => inside(pin("오타루 오르골당 본관"))).toBe(true);
  expect(await zoom()).toBe(zoomedIn);

  // A moved map stays put while the page refreshes after a change, until the user frames the day again.
  await drag(160, 90);
  await page.waitForTimeout(300);
  const moved = await offset(pin("오타루 운하"));
  await row("르타오 디저트").locator(".schedule-visit summary").click();
  await row("르타오 디저트").getByRole("button", { name: "방문 완료" }).click();
  await expect(row("르타오 디저트").locator(".schedule-visit summary")).toHaveAccessibleName(/방문 상태: 방문 완료/);
  await page.waitForTimeout(300);
  expect(await offset(pin("오타루 운하"))).toEqual(moved);
  await canvas.getByRole("button", { name: "다시 맞추기" }).click();
  for (const name of located) await expect.poll(() => inside(pin(name))).toBe(true);
  expect(await zoom()).toBeCloseTo(zoomBefore, 1);

  // Pressing a pin selects its row and scrolls the list to it.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(row("삼각시장 아침 해산물")).not.toBeInViewport();
  await pin("삼각시장").click();
  await expect(row("삼각시장 아침 해산물")).toHaveAttribute("data-map-selected", "true");
  await expect(row("삼각시장 아침 해산물")).toBeInViewport({ ratio: 1 });
  await expect(pin("삼각시장")).toHaveAttribute("aria-pressed", "true");

  // A linked place without coordinates is fixed from its row and the editor returns to the same day and schedule.
  await row("사카이마치 거리 산책").getByRole("link", { name: "사카이마치 거리 위치 등록" }).click();
  const editor = page.getByRole("dialog", { name: "장소 위치 등록" });
  await editor.getByLabel("위도").fill("43.19456");
  await editor.getByLabel("경도").fill("141.00183");
  await capture("day-map-place-edit-1440");
  await editor.getByRole("button", { name: "장소 저장" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page).toHaveURL(/itinerary\?date=2027-02-19&selected=[0-9a-f-]+#schedule-[0-9a-f-]+$/);
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(4, { timeout: 12000 });
  await expect(pin("사카이마치 거리")).toHaveText("3");
  await expect(pin("사카이마치 거리")).toHaveAttribute("aria-pressed", "true");
  await expect(row("사카이마치 거리 산책")).toHaveAttribute("data-map-selected", "true");
  await expect(row("사카이마치 거리 산책")).toBeInViewport();
  await expect(page.getByText("좌표 없음", { exact: true })).toHaveCount(3);
  // Two of the stops are now consecutive and located, so the visit-order line is drawn.
  await expect(dayMap).toContainText("점선은 방문 순서예요.");
  await row("유리 공방 구경").getByRole("link", { name: "유리 공방 구경 다른 장소 검색" }).click();
  await expect(page.getByRole("heading", { name: "일정 수정" })).toBeVisible();
  await page.goBack();
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(4, { timeout: 12000 });

  // Changing the date frames the new day: one located place opens at street level, none shows guidance instead of a map.
  await page.locator(".editorial-date-nav").getByRole("link", { name: "2027. 2. 18." }).click();
  await expect(page.locator("#schedule-title")).toContainText("Day 2");
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(1);
  await expect(pin("니조 시장")).toHaveText("1");
  await expect.poll(zoom).toBeGreaterThanOrEqual(15.5);
  await expect(row("시계탑 들르기").getByText("좌표 없음", { exact: true })).toBeVisible();
  await capture("day-map-one-place-1440");
  await page.locator(".editorial-date-nav").getByRole("link", { name: "2027. 2. 20." }).click();
  await expect(page.locator("#schedule-title")).toContainText("Day 4");
  await expect(dayMap).toContainText("이날 일정에 연결된 장소에 좌표가 없어 지도에 표시할 수 없어요.");
  await expect(canvas).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "시로이 고이비토 파크" })).toBeVisible();
  await capture("day-map-no-coordinates-1440");
  await page.locator(".editorial-date-nav").getByRole("link", { name: "2027. 2. 21." }).click();
  await expect(dayMap).toContainText("일정을 추가하면 이날의 지도를 볼 수 있어요.");
  await page.locator(".editorial-date-nav").getByRole("link", { name: "2027. 2. 17." }).click();
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(2, { timeout: 12000 });
  await expect(dayMap).toContainText("점선은 방문 순서예요.");

  // Tablet width keeps the schedule and map side by side with the day cards across the top.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`${trip}/itinerary?date=2027-02-19`);
  await expect(page.locator("button.kioku-map-pin")).toHaveCount(4, { timeout: 12000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024);
  await capture("day-map-otaru-1024");

  // Phones: the map opens and closes above the schedule and keeps the date, selection and list position.
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 844 });
    await page.evaluate(() => { try { localStorage.removeItem("kioku.dayMap.open"); } catch { /* unavailable */ } });
    await page.goto(`${trip}/itinerary?date=2027-02-19`);
    const toggle = page.getByRole("button", { name: "지도 펼치기" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(canvas).toHaveCount(0);
    await expect(dayMap).toContainText("지도 핀 4곳 · 위치 미등록 일정 3개");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`day-map-closed-${width}`);
    await row("오르골당 본관").getByRole("button", { name: /오르골당 본관 지도에서 보기$/ }).click();
    await expect(row("오르골당 본관")).toHaveAttribute("data-map-selected", "true");
    // The list is read below the map and above the bottom tabs.
    const readable = async (target: ReturnType<typeof row>) => {
      const box = (await target.boundingBox())!;
      const dock = (await dayMap.boundingBox())!;
      const tabs = (await page.getByRole("navigation", { name: "여행 바로가기" }).boundingBox())!;
      // A row taller than the space left starts right under the map.
      const room = tabs.y - dock.y - dock.height;
      return box.y >= dock.y + dock.height - 1 && box.y + Math.min(box.height, room - 12) <= tabs.y + 1;
    };
    const below = async (target: ReturnType<typeof row>) =>
      Math.round((await target.boundingBox())!.y - (await dayMap.boundingBox())!.y - (await dayMap.boundingBox())!.height);
    await row("오르골당 본관").evaluate((node) => node.scrollIntoView({ block: "center" }));
    expect(await readable(row("오르골당 본관"))).toBe(true);
    const gap = await below(row("오르골당 본관"));
    await toggle.click();
    await expect(page.getByRole("button", { name: "지도 접기" })).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("button.kioku-map-pin")).toHaveCount(4, { timeout: 12000 });
    await expect(pin("오타루 오르골당 본관")).toHaveAttribute("aria-pressed", "true");
    for (const name of located) await expect.poll(() => inside(pin(name))).toBe(true);
    // The selected row keeps its place under the opened map, moving up only as far as needed to stay above the tabs.
    await expect.poll(() => readable(row("오르골당 본관"))).toBe(true);
    expect(await below(row("오르골당 본관"))).toBeLessThanOrEqual(gap + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`day-map-open-${width}`);

    // The pin brings its row out from under the map and above the bottom tabs.
    await pin("오타루 운하").click();
    const canal = row("오타루 운하 야경");
    await expect(canal).toHaveAttribute("data-map-selected", "true");
    await expect.poll(() => readable(canal)).toBe(true);
    await capture(`day-map-pin-row-${width}`);

    const zoomOpen = await zoom();
    const canalGap = await below(canal);
    await page.getByRole("button", { name: "지도 접기" }).click();
    await expect(canvas).toBeHidden();
    await expect(canal).toHaveAttribute("data-map-selected", "true");
    await expect.poll(() => readable(canal)).toBe(true);
    await capture(`day-map-collapsed-${width}`);
    await page.getByRole("button", { name: "지도 펼치기" }).click();
    await expect(pin("오타루 운하")).toHaveAttribute("aria-pressed", "true");
    expect(await zoom()).toBe(zoomOpen);
    await expect.poll(() => readable(canal)).toBe(true);
    expect(Math.abs(await below(canal) - canalGap)).toBeLessThanOrEqual(16);
    await expect(page).toHaveURL(/date=2027-02-19$/);

    // The open map follows a date change and is remembered on this device.
    await page.locator(".editorial-date-nav").getByRole("link", { name: "2027. 2. 18." }).click();
    await expect(page.locator("#schedule-title")).toContainText("Day 2");
    await expect(page.getByRole("button", { name: "지도 접기" })).toBeVisible();
    await expect(page.locator("button.kioku-map-pin")).toHaveCount(1, { timeout: 12000 });
    await page.reload();
    await expect(page.getByRole("button", { name: "지도 접기" })).toBeVisible();
    await expect(page.locator("button.kioku-map-pin")).toHaveCount(1, { timeout: 12000 });
  }
});

test("shared guide shows only the selected day's pins in the owner preview and both guest links", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const { trip } = await seedOtaruTrip("오타루 동행 지도 수첩");
  const live = process.env.PLAYWRIGHT_LIVE_MAP === "1";
  const stubMap = (tab: typeof page) => tab.route(mapStyle, (route) => live ? route.continue()
    : route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  const capture = async (tab: typeof page, name: string) => {
    if (!process.env.KIOKU_UI_SCREENSHOTS) return;
    await tab.evaluate(() => document.fonts.ready);
    await tab.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/${name}.png`, animations: "disabled" });
  };
  const otaru = ["삼각시장", "오타루 오르골당 본관", "오타루 운하"];
  const elsewhere = ["오도리 공원", "삿포로 TV 타워", "니조 시장"];

  // Checks one date of the guide: its schedule, its pins (and no other day's pins), and how the map is framed.
  async function checkDay(tab: typeof page, day: 1 | 2 | 3 | 4 | 5, name: string) {
    const days = tab.getByRole("navigation", { name: "공유 일정 날짜" });
    await expect(days.getByRole("link", { name: new RegExp(`Day ${day}`) })).toHaveAttribute("aria-current", "date");
    const pins = tab.locator("button.kioku-map-pin");
    const pin = (label: string) => tab.getByRole("button", { name: `지도 핀: ${label}` });
    const places = tab.getByRole("region", { name: /이날 방문 장소/ });
    const viewport = places.locator(".place-map-viewport");
    const inside = async (label: string) => {
      const [frame, box] = [(await viewport.boundingBox())!, (await pin(label).boundingBox())!];
      return box.x >= frame.x && box.y >= frame.y && box.x + box.width <= frame.x + frame.width && box.y + box.height <= frame.y + frame.height;
    };
    if (day === 3) {
      await expect(tab.getByRole("heading", { name: "삼각시장 아침 해산물" })).toBeVisible();
      await expect(pins).toHaveCount(3, { timeout: 12000 });
      for (const [label, number] of [["삼각시장", "2"], ["오타루 오르골당 본관", "5"], ["오타루 운하", "7"]]) {
        await expect(pin(label)).toHaveText(number);
        await expect.poll(() => inside(label)).toBe(true);
      }
      for (const label of elsewhere) await expect(pin(label)).toHaveCount(0);
      await expect.poll(async () => Number(await viewport.getAttribute("data-map-zoom"))).toBeGreaterThan(13);
      await expect(places).toContainText("좌표가 없는 장소 4곳은 목록에서 확인하세요.");
      await expect(places.getByText("좌표 없음 · 지도에 표시되지 않아요")).toHaveCount(4);
      await expect(tab.locator(".shared-entry-place .place-number")).toHaveText(["1", "2", "3", "4", "5", "6", "7"]);
    } else if (day === 4) {
      await expect(tab.getByRole("heading", { name: "시로이 고이비토 파크" })).toBeVisible();
      await expect(tab.getByRole("heading", { name: "모이와산 야경" })).toBeVisible();
      await expect(places.getByRole("status")).toContainText("이 날짜에는 지도에 표시할 좌표가 없어요.");
      await expect(tab.getByRole("region", { name: "장소 지도" })).toHaveCount(0);
      await expect(pins).toHaveCount(0);
    } else if (day === 1) {
      await expect(pins).toHaveCount(2, { timeout: 12000 });
      await expect(pin("오도리 공원")).toHaveText("1");
      await expect(pin("삿포로 TV 타워")).toHaveText("2");
      for (const label of otaru) await expect(pin(label)).toHaveCount(0);
      await expect(places).toContainText("점선은 방문 순서예요.");
    } else if (day === 2) {
      await expect(pins).toHaveCount(1, { timeout: 12000 });
      await expect(pin("니조 시장")).toBeVisible();
      await expect.poll(async () => Number(await viewport.getAttribute("data-map-zoom"))).toBeGreaterThanOrEqual(15.5);
    }
    expect(await tab.evaluate(() => document.documentElement.scrollWidth)).toBe(await tab.evaluate(() => innerWidth));
    if (process.env.KIOKU_UI_SCREENSHOTS) await places.scrollIntoViewIfNeeded();
    await capture(tab, `${name}-day${day}`);
  }
  async function goDay(tab: typeof page, day: number) {
    await tab.getByRole("navigation", { name: "공유 일정 날짜" }).getByRole("link", { name: new RegExp(`Day ${day}`) }).click();
  }
  // Day 3 → 4 (no coordinates) → 3 → 1 → 2 → 3: the map follows each date and nothing carries over.
  async function roundTrip(tab: typeof page, name: string) {
    await checkDay(tab, 3, name);
    for (const day of [4, 3, 1, 2, 3] as const) {
      await goDay(tab, day);
      await checkDay(tab, day, name);
    }
  }

  await stubMap(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  await page.goto(`${trip}/share?preview=1&date=2027-02-19`);
  await roundTrip(page, "shared-preview-1440");

  await page.goto(`${trip}/share`);
  await page.getByRole("button", { name: "링크 공유 켜기" }).click();
  await expect(page.getByText("공유 중", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "링크 확인" }).click();
  const link = await page.getByRole("textbox", { name: "동행자 공유 링크" }).inputValue();
  const token = new URL(link).pathname.split("/").at(-1)!;

  // A signed-out guest on the path link, desktop and phone.
  const guest = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await stubMap(guest);
    await guest.goto(`${link}/day/2027-02-19`);
    await roundTrip(guest, "shared-guest-1440");
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.goto(`${link}/day/2027-02-19`);
    await roundTrip(guest, "shared-guest-390");
  } finally {
    await guest.close();
  }

  // The fragment link keeps the token out of the request path and walks the same dates.
  const fragment = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await stubMap(fragment);
    await fragment.goto(`${appUrl}/s?date=2027-02-19#${token}`);
    await roundTrip(fragment, "shared-fragment-390");
    expect(new URL(fragment.url()).hash).toBe("#" + token);
  } finally {
    await fragment.close();
  }
});

test("trip overview summarizes five days, opens one day with its map and returns to all days", async ({ page }) => {
  test.setTimeout(150_000);
  const { trip } = await seedOtaruTrip("오타루 전체 일정 수첩");
  if (process.env.PLAYWRIGHT_LIVE_MAP !== "1") {
    await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  }
  const capture = async (name: string) => {
    if (!process.env.KIOKU_UI_SCREENSHOTS) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${process.env.KIOKU_UI_SCREENSHOTS}/${name}.png`, animations: "disabled" });
  };
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  const summaries = page.getByRole("list", { name: "날짜별 요약" });
  const summary = (day: number) => summaries.getByRole("link", { name: new RegExp(`^Day ${day} · `) });
  const strip = page.getByRole("navigation", { name: "전체 일정 날짜" });
  const stripDay = (day: number) => strip.getByRole("link", { name: new RegExp(`^Day ${day} · `) });
  const pins = page.locator("button.kioku-map-pin");
  const pin = (label: string) => page.getByRole("button", { name: `지도 핀: ${label}` });
  const dayMap = page.getByRole("region", { name: "이날의 지도" });
  const row = (title: string) => page.locator("[data-schedule-id]").filter({ has: page.getByRole("heading", { name: title, exact: true }) });

  // All five days at a glance: region (when an address names a city), main stops, moves and counts.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${trip}/itinerary?date=2027-02-17`);
  await page.getByRole("navigation", { name: "일정 분류" }).getByRole("link", { name: "전체 일정" }).click();
  await expect(page).toHaveURL(/view=all$/);
  await expect(summaries.getByRole("listitem")).toHaveCount(5);
  await expect(summary(1)).toContainText("札幌");
  await expect(summary(1)).toContainText("신치토세 공항 도착");
  await expect(summary(1)).toContainText("일정 3개 · 지도 핀 2곳");
  await expect(summary(2)).toContainText("니조 시장 아침");
  await expect(summary(3).locator(".overview-region")).toHaveText("오타루");
  await expect(summary(3).locator(".overview-highlights > span")).toHaveText(["삼각시장 아침 해산물", "사카이마치 거리 산책", "유리 공방 구경"]);
  await expect(summary(3).locator(".overview-moves")).toHaveText("오타루역 도착 → 삿포로로 돌아가기");
  await expect(summary(3)).toContainText("일정 8개 · 지도 핀 3곳");
  await expect(summary(4).locator(".overview-region")).toHaveCount(0);
  await expect(summary(4)).toContainText("일정 2개");
  await expect(summary(4)).not.toContainText("지도 핀");
  await expect(summary(5)).toContainText("일정 없음");
  await expect(page.getByRole("region", { name: "장소 지도" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
  await capture("overview-1440");

  // Opening a day shows its schedule and frames its map; other days' pins never appear.
  await summary(3).click();
  await expect(page).toHaveURL(/date=2027-02-19&view=all&day=2027-02-19$/);
  await expect(stripDay(3)).toHaveAttribute("aria-current", "date");
  await expect(page.getByRole("heading", { name: "Day 3 · 2027. 2. 19." })).toBeVisible();
  await expect(page.locator("[data-schedule-id]")).toHaveCount(8);
  await expect(pins).toHaveCount(3, { timeout: 12000 });
  for (const [label, number] of [["삼각시장", "2"], ["오타루 오르골당 본관", "5"], ["오타루 운하", "7"]]) await expect(pin(label)).toHaveText(number);
  await expect(pin("오도리 공원")).toHaveCount(0);
  await row("오르골당 본관").getByRole("heading").click();
  await expect(pin("오타루 오르골당 본관")).toHaveAttribute("aria-pressed", "true");
  await capture("overview-day3-1440");

  // A day without coordinates keeps its schedule and explains the missing map.
  await stripDay(4).click();
  await expect(page.getByRole("heading", { name: "Day 4 · 2027. 2. 20." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "시로이 고이비토 파크" })).toBeVisible();
  await expect(dayMap).toContainText("이날 일정에 연결된 장소에 좌표가 없어 지도에 표시할 수 없어요.");
  await expect(pins).toHaveCount(0);
  await capture("overview-day4-1440");
  await stripDay(1).click();
  await expect(pins).toHaveCount(2, { timeout: 12000 });
  await expect(dayMap).toContainText("점선은 방문 순서예요.");
  await stripDay(2).click();
  await expect(pins).toHaveCount(1, { timeout: 12000 });
  await expect.poll(async () => Number(await dayMap.locator(".place-map-viewport").getAttribute("data-map-zoom"))).toBeGreaterThanOrEqual(15.5);

  // Back to all days.
  await page.getByRole("link", { name: "전체 보기" }).click();
  await expect(page).toHaveURL(/view=all$/);
  await expect(summaries.getByRole("listitem")).toHaveCount(5);
  await expect(strip).toHaveCount(0);
  await expect(page.getByRole("region", { name: "장소 지도" })).toHaveCount(0);

  // Phones: the selected day is fully visible in the day row, also for the last day of the trip.
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => { try { localStorage.removeItem("kioku.dayMap.open"); } catch { /* unavailable */ } });
    const fullyVisible = async (day: number) => {
      const [frame, card] = [(await strip.boundingBox())!, (await stripDay(day).boundingBox())!];
      return card.x >= frame.x - 0.5 && card.x + card.width <= frame.x + frame.width + 0.5 && card.x >= 0 && card.x + card.width <= width;
    };
    await page.goto(`${trip}/itinerary?date=2027-02-21&view=all&day=2027-02-21`);
    await expect(stripDay(5)).toHaveAttribute("aria-current", "date");
    expect(await fullyVisible(5)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`overview-day5-${width}`);
    await stripDay(3).click();
    await expect(stripDay(3)).toHaveAttribute("aria-current", "date");
    expect(await fullyVisible(3)).toBe(true);
    await page.getByRole("button", { name: "지도 펼치기" }).click();
    await expect(pins).toHaveCount(3, { timeout: 12000 });
    await capture(`overview-day3-${width}`);
    await stripDay(4).click();
    await expect(page.getByRole("heading", { name: "시로이 고이비토 파크" })).toBeVisible();
    expect(await fullyVisible(4)).toBe(true);
    await expect(dayMap).toContainText("좌표가 없어 지도에 표시할 수 없어요");
    await expect(pins).toHaveCount(0);
    await page.getByRole("link", { name: "전체 보기" }).click();
    await expect(summaries.getByRole("listitem")).toHaveCount(5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture(`overview-${width}`);
  }
});

// Opt-in timing run for the day itinerary map. Set KIOKU_DAY_MAP_PERF to a JSONL output path; it is skipped otherwise.
// The same steps run against the separate map page (before) and the combined day view (after) so results compare directly.
test("perf day itinerary and map timings", async ({ page }) => {
  const output = process.env.KIOKU_DAY_MAP_PERF;
  test.skip(!output, "Set KIOKU_DAY_MAP_PERF to record timings.");
  test.setTimeout(900_000);
  const runs = Number(process.env.KIOKU_DAY_MAP_PERF_RUNS ?? 5);
  const { trip } = await seedOtaruTrip();
  const live = process.env.PLAYWRIGHT_LIVE_MAP === "1";
  if (!live) await page.route(mapStyle, (route) => route.fulfill({ json: testStyle, headers: { "access-control-allow-origin": "*" } }));
  await page.addInitScript(() => {
    // Every measured load starts with the phone map closed, as on a first visit.
    try { localStorage.removeItem("kioku.dayMap.open"); } catch { /* unavailable */ }
    const marks: Record<string, number> = {};
    Object.defineProperty(window, "kiokuMarks", { value: marks });
    const mark = (key: string) => { if (!(key in marks)) marks[key] = performance.now(); };
    new MutationObserver(() => {
      if (document.querySelector("[data-schedule-id]")) mark("row");
      if (document.querySelector('[data-map-state="ready"]')) mark("mapReady");
      if (document.querySelectorAll("button.kioku-map-pin").length >= 3) mark("pins");
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-map-state"] });
  });
  await page.goto("/auth/confirm?type=email&token_hash=local-fixture-link");
  const day3 = `${trip}/itinerary?date=2027-02-19`;
  const record = (row: object) => appendFileSync(output!, JSON.stringify({ map: live ? "live" : "stub", ...row }) + "\n");

  // Clicks an element in the page and resolves with the milliseconds until `done` first holds, polled every frame.
  const timed = (selector: string, done: string) => page.evaluate(([selector, done]) => new Promise<number>((resolve, reject) => {
    const target = typeof selector === "string" && selector.startsWith("text:")
      ? [...document.querySelectorAll<HTMLElement>("a, button")].find((node) => node.textContent?.trim() === selector.slice(5))
      : document.querySelector<HTMLElement>(selector);
    if (!target) return reject(new Error("missing " + selector));
    const check = new Function(`return (${done})`) as () => boolean;
    const start = performance.now();
    target.click();
    const limit = start + 30_000;
    (function tick() {
      if (check()) resolve(performance.now() - start);
      else if (performance.now() > limit) reject(new Error("timeout " + done));
      else requestAnimationFrame(tick);
    })();
  }), [selector, done] as const);
  const mapWithPins = (count: number) => `document.querySelector('[data-map-state="ready"]') && document.querySelectorAll("button.kioku-map-pin").length === ${count}`;

  for (const [viewport, width, height] of [["desktop", 1280, 900], ["mobile", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    for (let run = 0; run <= runs; run++) {
      // A. First schedule display (and, if the day map is part of the page, when it becomes usable).
      await page.goto(day3);
      await expect(page.getByRole("heading", { name: "삼각시장 아침 해산물" })).toBeVisible();
      const combined = await page.locator("[data-day-map]").count() > 0;
      if (combined && viewport === "desktop") await page.waitForFunction(mapWithPins(3), undefined, { timeout: 30_000 });
      const load = await page.evaluate(() => {
        const marks = Reflect.get(window, "kiokuMarks") as Record<string, number>;
        const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
        return { ttfb: nav.responseStart, dcl: nav.domContentLoadedEventEnd, row: marks.row, mapReady: marks.mapReady, pins: marks.pins };
      });
      // B. From the schedule to a usable map with Day 3 pins.
      let toMap: number;
      let toMapHow: string;
      if (!combined) {
        toMapHow = "row place link → map page";
        toMap = await timed("[data-schedule-id]:nth-child(2) a.editorial-place-link", mapWithPins(3));
      } else if (viewport === "desktop") {
        toMapHow = "already on the page (first row → pins)";
        toMap = load.pins - load.row;
      } else {
        toMapHow = "open map panel";
        toMap = await timed("text:지도 펼치기", mapWithPins(3));
      }
      // C. Date switch to Day 2 (one located place): list first, then the map for the new date.
      let switchList: number;
      let switchMap: number | null = null;
      if (combined) {
        await page.goto(day3);
        await expect(page.getByRole("heading", { name: "삼각시장 아침 해산물" })).toBeVisible();
        if (viewport === "mobile") await page.getByRole("button", { name: "지도 펼치기" }).click();
        await page.waitForFunction(mapWithPins(3), undefined, { timeout: 30_000 });
        switchList = await timed('.editorial-date-nav a[aria-label="2027. 2. 18."]', `document.querySelector("#schedule-title")?.textContent.includes("Day 2")`);
        switchMap = switchList + await page.evaluate(() => new Promise<number>((resolve) => {
          const start = performance.now();
          (function tick() {
            const zoom = Number(document.querySelector("[data-map-zoom]")?.getAttribute("data-map-zoom"));
            if (document.querySelectorAll("button.kioku-map-pin").length === 1 && zoom >= 15) resolve(performance.now() - start);
            else requestAnimationFrame(tick);
          })();
        }));
      } else {
        await page.goto(day3);
        await expect(page.getByRole("heading", { name: "삼각시장 아침 해산물" })).toBeVisible();
        switchList = await timed('.editorial-date-nav a[aria-label="2027. 2. 18."]', `document.querySelector("#schedule-title")?.textContent.includes("Day 2")`);
        // The separate map page switches its own date: measure it on the map page for Day 3 → Day 2.
        await page.goto(`${trip}/map?date=2027-02-19&filter=date${viewport === "mobile" ? "&view=map" : ""}`);
        await page.waitForFunction(mapWithPins(3), undefined, { timeout: 30_000 });
        switchMap = await timed('.places-days a[aria-label="2027. 2. 18."]', `document.querySelector('[data-map-state="ready"]') && document.querySelectorAll("button.kioku-map-pin").length === 1`);
      }
      if (run > 0) record({ viewport, run, combined, ...load, toMap, toMapHow, switchList, switchMap });
    }
  }
});
