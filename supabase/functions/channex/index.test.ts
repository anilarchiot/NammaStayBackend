// End-to-end check of the `channex` edge function with Supabase and Channex faked (no network, no keys).
// Proves the number of Channex ARI requests per action and their exact bodies.
// Run: deno test --allow-env --allow-read --allow-net=none supabase/functions/channex/index.test.ts
//   (needs "nodeModulesDir": "auto" or a node_modules with @supabase/supabase-js)
import { assertEquals, assert } from "jsr:@std/assert@1";

const P = "f3c19b7b-3082-41e4-aae0-1c73140e0b96";
const PROP = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";       // NammaStay property (fake)
const TWIN_ROOM = "9da9c2e3-9960-4a5d-a3ab-344b765e939a", DOUBLE_ROOM = "79048981-87d3-49d9-b26c-bbc6d31f0276";
const TWIN_BAR = "f6627401-e9d7-4142-a006-03b787526875", DOUBLE_BAR = "0fe8c264-9666-4620-8d0f-4fb7a76c298d";
const BED_T = "11111111-1111-4111-8111-111111111111", BED_D = "22222222-2222-4222-8222-222222222222";

Deno.env.set("SUPABASE_URL", "http://supabase.test"); Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service"); Deno.env.set("SUPABASE_ANON_KEY", "anon");
Deno.env.set("CHANNEX_URL", "http://channex.test"); Deno.env.set("CHANNEX_API_KEY", "fake-key"); Deno.env.set("CRON_SECRET", "cron");

type Call = { method: string; path: string; body: any };
let channex: Call[] = []; let rpcs: Call[] = []; let state: Record<string, any> = {};
let taskN = 0;
const nights = () => {
  const out = []; const d0 = new Date(Date.UTC(2027, 10, 18));
  for (let i = 0; i < 10; i++) {
    const date = new Date(d0.getTime() + i * 864e5).toISOString().slice(0, 10);
    out.push({ room_type_id: TWIN_ROOM, rate_plan_id: TWIN_BAR, date, availability: date === "2027-11-21" ? 7 : 8, rate: 10000 + (i % 3) * 1500, min_stay: 1 });
    out.push({ room_type_id: DOUBLE_ROOM, rate_plan_id: DOUBLE_BAR, date, availability: date === "2027-11-25" ? 0 : 1, rate: 15000, min_stay: i > 6 ? 2 : 1 });
  }
  return out;
};
const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const url = new URL(req.url); const text = req.method === "GET" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  if (url.host === "channex.test") {
    const path = url.pathname.replace("/api/v1", "") + url.search;
    channex.push({ method: req.method, path, body });
    if (path.startsWith("/room_types")) return res({ data: [{ id: TWIN_ROOM, attributes: { title: "Twin Room" } }, { id: DOUBLE_ROOM, attributes: { title: "Double Room" } }] });
    if (path.startsWith("/rate_plans")) return res({ data: [{ id: TWIN_BAR, attributes: { title: "Best Available Rate", room_type_id: TWIN_ROOM } }, { id: DOUBLE_BAR, attributes: { title: "Best Available Rate", room_type_id: DOUBLE_ROOM } }] });
    if (path.startsWith("/booking_revisions/feed")) { const f = state.feed || []; state.feed = []; return res({ data: f }); }
    if (/\/booking_revisions\/[^/]+\/ack/.test(path)) return res({ meta: { message: "Success" } });
    if (path === "/restrictions" || path === "/availability") {
      if (state.fail429 && state.fail429-- > 0) return res({ errors: { title: "Too many requests" } }, 429);
      return res({ data: [{ id: `00000000-0000-4000-8000-${String(++taskN).padStart(12, "0")}`, type: "task" }], meta: { message: "Success" } });
    }
    return res({ data: [] });
  }
  // Supabase REST / RPC
  const m = url.pathname.match(/\/rest\/v1\/rpc\/(\w+)/);
  if (m) {
    rpcs.push({ method: "RPC", path: m[1], body });
    const fake: Record<string, unknown> = {
      _cx_key: null, cx_status: state.notStaff ? null : {}, cx_mark: null, cx_ari: nights(), cx_property_for: PROP, cx_import: { booking_ids: [] }, cx_prune: [],
      cx_setup_data: { link: { cx_property_id: P }, property: { timezone: "Asia/Kolkata" } },
      cx_links_due: [{ property_id: PROP, cx_property_id: P, push: true }],
    };
    if (m[1] === "cx_status" && state.notStaff) return res({ message: "Only the owner or manager." }, 403);
    return res(fake[m[1]] ?? null);
  }
  const t = url.pathname.match(/\/rest\/v1\/(\w+)/)?.[1];
  const single = (req.headers.get("accept") || "").includes("vnd.pgrst.object");
  const tables: Record<string, unknown> = {
    channex_links: state.link || { dirty_at: "2026-11-30T02:00:00Z", last_push_at: "2026-11-30T01:00:00Z" },
    properties: { timezone: "Asia/Kolkata" },
    bookings: (state.bookings || []).map((k: any) => ({ property_id: PROP, ...k })),
        channex_room_map: [{ bed_ids: [BED_T], cx_room_type_id: TWIN_ROOM }, { bed_ids: [BED_D], cx_room_type_id: DOUBLE_ROOM }],
  };
  const v = tables[t || ""] ?? [];
  return res(single ? (Array.isArray(v) ? (v[0] ?? null) : v) : Array.isArray(v) ? v : [v]);
}) as typeof fetch;

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; return {} as Deno.HttpServer; };
await import("./index.ts");

const staff = (body: unknown) => handler(new Request("http://fn.test/channex", { method: "POST", headers: { Authorization: "Bearer user", "content-type": "application/json" }, body: JSON.stringify({ property_id: PROP, ...body as object }) }));
const ari = () => channex.filter((c) => c.method === "POST" && (c.path === "/restrictions" || c.path === "/availability"));
const reset = () => { channex = []; rpcs = []; state = {}; };

Deno.test("Test 7 save from the Channex screen → exactly ONE /restrictions request with merged, typed values", async () => {
  reset();
  const r = await (await staff({ action: "restrictions", rows: [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-01", date_to: "2027-11-10", cta: true, ctd: false, max_stay: 4, min_stay: 1 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-10", date_to: "2027-11-16", cta: true, min_stay: 2 },
  ] })).json();
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].body, { values: [
    { property_id: P, rate_plan_id: TWIN_BAR, date_from: "2027-11-01", date_to: "2027-11-10", min_stay_arrival: 1, min_stay_through: 1, max_stay: 4, closed_to_arrival: true, closed_to_departure: false },
    { property_id: P, rate_plan_id: DOUBLE_BAR, date_from: "2027-11-10", date_to: "2027-11-16", min_stay_arrival: 2, min_stay_through: 2, closed_to_arrival: true },
  ] });
  assertEquals(r.task_ids.length, 1);
});

Deno.test("Test 10 availability save → ONE /availability request with date ranges", async () => {
  reset();
  await staff({ action: "availability", rows: [
    { room_type_id: TWIN_ROOM, date_from: "2027-11-10", date_to: "2027-11-16", availability: 3 },
    { room_type_id: DOUBLE_ROOM, date_from: "2027-11-17", date_to: "2027-11-24", availability: 4 },
  ] });
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].path, "/availability");
  assertEquals(ari()[0].body.values.map((v: any) => [v.room_type_id, v.date_from, v.date_to, v.availability]),
    [[TWIN_ROOM, "2027-11-10", "2027-11-16", 3], [DOUBLE_ROOM, "2027-11-17", "2027-11-24", 4]]);
});

Deno.test("Test 1 Full sync button → exactly 2 ARI requests (availability, then rates & restrictions), task IDs returned", async () => {
  reset();
  const r = await (await staff({ action: "full_sync" })).json();
  assertEquals(ari().map((c) => c.path), ["/availability", "/restrictions"]);
  for (const v of ari()[1].body.values) for (const k of ["rate", "min_stay_arrival", "min_stay_through", "max_stay", "closed_to_arrival", "closed_to_departure", "stop_sell"]) assert(k in v, k);
  assertEquals(r.task_ids.availability.length, 1); assertEquals(r.task_ids.restrictions.length, 1);
  assertEquals(channex.filter((c) => c.method === "DELETE").length, 0);
});

Deno.test("429 from Channex is retried, the update is not dropped and not duplicated", async () => {
  reset(); state.fail429 = 1;
  const r = await (await staff({ action: "restrictions", rows: [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-22", rate_minor: 33300 }] })).json();
  assertEquals(r.ok, true);
  assertEquals(ari().length, 2);                         // the 429 + the one retry that succeeded
  assertEquals(ari()[1].body, { values: [{ property_id: P, rate_plan_id: TWIN_BAR, date_from: "2027-11-22", date_to: "2027-11-22", rate: "333.00" }] });
});

Deno.test("Test 8 beyond Channex's 500-day window → end shortened and reported, still one request", async () => {
  reset();
  const r = await (await staff({ action: "restrictions", rows: [
    { rate_plan_id: TWIN_BAR, date_from: "2027-12-01", date_to: "2028-05-01", rate_minor: 43200, cta: false, ctd: false, min_stay: 2 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-12-01", date_to: "2028-05-01", rate_minor: 34200, min_stay: 3 },
  ] })).json();
  assertEquals(ari().length, 1);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const last = new Date(Date.parse(today + "T00:00:00Z") + 499 * 864e5).toISOString().slice(0, 10);
  const expectTo = last < "2028-05-01" ? last : "2028-05-01";
  assertEquals(ari()[0].body.values.map((v: any) => v.date_to), [expectTo, expectTo]);
  assertEquals(r.notes.length, expectTo === "2028-05-01" ? 0 : 2);
});

Deno.test("Test 9 via a NammaStay booking (cron) → ONE /availability request with only the booked room nights", async () => {
  reset();
  state.bookings = [
    { bed_id: BED_T, check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" },   // 14:00 → 11:00 IST
    { bed_id: BED_D, check_in_at: "2027-11-25T08:30:00Z", check_out_at: "2027-11-26T05:30:00Z" },
  ];
  const r = await handler(new Request("http://fn.test/channex", { method: "POST", headers: { "x-cron-secret": "cron" }, body: "{}" }));
  assertEquals(r.status, 200);
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].body, { values: [
    { property_id: P, room_type_id: DOUBLE_ROOM, date_from: "2027-11-25", date_to: "2027-11-25", availability: 0 },
    { property_id: P, room_type_id: TWIN_ROOM, date_from: "2027-11-21", date_to: "2027-11-21", availability: 7 },
  ] });
});

Deno.test("cron with nothing changed outside off-peak hours sends nothing (no full sync on a timer)", async () => {
  reset(); state.link = { dirty_at: "2026-11-30T01:00:00Z", last_push_at: "2026-11-30T02:00:00Z" };
  await handler(new Request("http://fn.test/channex", { method: "POST", headers: { "x-cron-secret": "cron" }, body: "{}" }));
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false }).format(new Date()));
  assertEquals(ari().length, h >= 2 && h < 5 ? 2 : 0);
});

Deno.test("Test 11 webhook → revision imported by its Channex booking UUID and acknowledged on /booking_revisions/<revision>/ack", async () => {
  reset();
  const REV = "5b1c1d7e-8f2a-4c3b-9d4e-1a2b3c4d5e6f", BK = "0d4f8a2c-6b1e-4f3a-8c2d-7e9f0a1b2c3d";
  state.feed = [
    { id: REV, attributes: { booking_id: BK, property_id: P, status: "new", unique_id: "BDC-99", ota_reservation_code: "99" } },
    { id: "not-a-uuid", attributes: { booking_id: "BDC-1", property_id: P, status: "new" } },
  ];
  const r = await (await handler(new Request(`http://fn.test/channex?hook=1`, { method: "POST", body: JSON.stringify({ event: "booking_new", property_id: P }) }))).json();
  assertEquals(r.saved, 1);
  const imp = rpcs.filter((c) => c.path === "cx_import");
  assertEquals(imp.length, 1);
  assertEquals(imp[0].body.p_rev.booking_id, BK); assertEquals(imp[0].body.p_rev.id, BK); assertEquals(imp[0].body.p_rev.revision_id, REV);
  assertEquals(channex.filter((c) => c.path.includes("/ack")).map((c) => c.path), [`/booking_revisions/${REV}/ack`]);
});

// ---- owner-UI sync (SHI-22): the website calls these right after the owner saves a booking, and from "Sync now"
const BOOKING = "33333333-3333-4333-8333-333333333333";
const LINK = { cx_property_id: P, enabled: true, dirty_at: "2026-11-30T02:00:00Z", last_push_at: "2026-11-30T01:00:00Z" };
const changed = (extra: Record<string, unknown> = {}) => { if (state.link === undefined) state.link = LINK; return staff({ action: "booking_changed", booking_id: BOOKING, ...extra }); };

Deno.test("New 1-night booking from the owner UI → ONE /availability request, only that night", async () => {
  reset();
  state.bookings = [{ id: BOOKING, bed_id: BED_T, check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" }];   // 14:00 → 11:00 IST
  const r = await (await changed()).json();
  assertEquals(r.ok, true);
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].path, "/availability");
  assertEquals(ari()[0].body, { values: [{ property_id: P, room_type_id: TWIN_ROOM, date_from: "2027-11-21", date_to: "2027-11-21", availability: 7 }] });
  assertEquals(r.task_ids.availability.length, 1);
  assertEquals(channex.filter((c) => c.method === "DELETE").length, 0);
});

Deno.test("Booking moved +1 week → ONE /availability request covering the ORIGINAL and the NEW night", async () => {
  reset();
  state.bookings = [{ id: BOOKING, bed_id: BED_T, check_in_at: "2027-11-25T08:30:00Z", check_out_at: "2027-11-26T05:30:00Z" }];
  const before = { bed_id: BED_T, check_in_at: "2027-11-18T08:30:00Z", check_out_at: "2027-11-19T05:30:00Z" };
  await (await changed({ before })).json();
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].body.values.map((v: any) => [v.room_type_id, v.date_from, v.date_to]), [[TWIN_ROOM, "2027-11-18", "2027-11-18"], [TWIN_ROOM, "2027-11-25", "2027-11-25"]]);
});

Deno.test("Booking moved to another room → both rooms are refreshed in the one request", async () => {
  reset();
  state.bookings = [{ id: BOOKING, bed_id: BED_D, check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" }];
  await (await changed({ before: { bed_id: BED_T, check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" } })).json();
  assertEquals(ari().length, 1);
  assertEquals(new Set(ari()[0].body.values.map((v: any) => v.room_type_id)), new Set([TWIN_ROOM, DOUBLE_ROOM]));
});

Deno.test("Deleted / cancelled booking → the freed nights are pushed from `before`", async () => {
  reset(); state.bookings = [];
  await (await changed({ before: { bed_id: BED_T, check_in_at: "2027-11-20T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" } })).json();
  assertEquals(ari().length, 1);
  assertEquals(ari()[0].body.values.map((v: any) => [v.date_from, v.date_to]), [["2027-11-20", "2027-11-20"], ["2027-11-21", "2027-11-21"]]);   // 21st has different availability in the fake, so no merge
});

Deno.test("booking_changed: a person who cannot see the booking and is not owner/manager is refused (403), nothing sent", async () => {
  reset(); state.notStaff = true; state.bookings = [];
  const r = await changed(); assertEquals(r.status, 403); await r.text();
  assertEquals(ari().length, 0);
});

Deno.test("booking_changed: front-desk staff who can see the booking may trigger it", async () => {
  reset(); state.notStaff = true;
  state.bookings = [{ id: BOOKING, bed_id: BED_T, check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" }];
  const r = await changed(); assertEquals(r.status, 200); await r.text();
  assertEquals(ari().length, 1);
});

Deno.test("booking_changed on a property without Channex → skipped, nothing sent, no error", async () => {
  reset(); state.link = null;
  const r = await (await changed()).json();
  assertEquals(r.ok, true); assert(r.skipped); assertEquals(ari().length, 0);
});

Deno.test("Sync now (card button, legacy `sync` action) → exactly 2 ARI requests, task IDs returned, nothing deleted", async () => {
  reset();
  const r = await (await staff({ action: "sync" })).json();
  assertEquals(r.ok, true);
  assertEquals(ari().map((c) => c.path), ["/availability", "/restrictions"]);
  assertEquals(r.task_ids.availability.length, 1); assertEquals(r.task_ids.restrictions.length, 1);
  assertEquals(channex.filter((c) => c.method === "DELETE").length, 0);
  assertEquals(rpcs.filter((c) => c.path === "cx_prune").length, 0);
});

Deno.test("Sync now still pushes when pulling OTA bookings fails (it used to abort before sending anything)", async () => {
  reset(); state.feed = [{ id: "5b1c1d7e-8f2a-4c3b-9d4e-1a2b3c4d5e6f", attributes: { booking_id: "0d4f8a2c-6b1e-4f3a-8c2d-7e9f0a1b2c3d", property_id: P, status: "new" } }];
  const real = globalThis.fetch;
  globalThis.fetch = ((i: Request | URL | string, init?: RequestInit) => String((i as Request).url ?? i).includes("/ack") ? Promise.resolve(res({ errors: "boom" }, 404)) : real(i, init)) as typeof fetch;
  try {
    const r = await (await staff({ action: "sync" })).json();
    assertEquals(r.ok, true);
    assertEquals(ari().map((c) => c.path), ["/availability", "/restrictions"]);
  } finally { globalThis.fetch = real; }
});

Deno.test("booking_changed: a bed not in channex_room_map is reported as unmapped, nothing sent", async () => {
  reset(); state.link = typeof LINK !== "undefined" ? LINK : { cx_property_id: P, enabled: true };
  state.bookings = [{ id: BOOKING, bed_id: "99999999-9999-4999-8999-999999999999", check_in_at: "2027-11-21T08:30:00Z", check_out_at: "2027-11-22T05:30:00Z" }];
  const r = await (await changed()).json();
  assertEquals(r.ok, true);
  assertEquals(r.unmapped, true);
  assertEquals(ari().length, 0);
});
