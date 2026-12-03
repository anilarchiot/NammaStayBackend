// Channex certification payloads, one block per test (docs.channex.io → PMS Certification Tests).
// Run: node --experimental-strip-types --test supabase/functions/channex/ari.test.ts
// IDs below are only test fixtures (Test Property - NammaStay on Channex staging); production code never hardcodes them.
// Per Channex (Andrew, 27 Nov 2026) NammaStay has ONE rate plan per room type: the "Bed & Breakfast" rows of
// tests 3–7 are not applicable and are not sent; the second rate plan ID on the form stays empty.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AriLimiter, addDays, availabilityDelta, availabilityValues, clampToHorizon, fullSyncValues, isUuidV4, minorToRate,
  nightDate, responseWarnings, restrictionValues, retryDelayMs, revisionForImport, stayNights, taskIds, type Night,
} from "./ari.ts";

const P = "f3c19b7b-3082-41e4-aae0-1c73140e0b96";          // Test Property - NammaStay (staging)
const TWIN_ROOM = "9da9c2e3-9960-4a5d-a3ab-344b765e939a";
const DOUBLE_ROOM = "79048981-87d3-49d9-b26c-bbc6d31f0276";
const TWIN_BAR = "f6627401-e9d7-4142-a006-03b787526875";    // Twin "Best Available Rate" (the only Twin plan)
const DOUBLE_BAR = "0fe8c264-9666-4620-8d0f-4fb7a76c298d";  // Double "Best Available Rate" (the only Double plan)

const R = (rate_plan_id: string, date_from: string, date_to: string, fields: Record<string, unknown>) =>
  ({ property_id: P, rate_plan_id, date_from, date_to, ...fields });
const A = (room_type_id: string, date_from: string, date_to: string, availability: number) =>
  ({ property_id: P, room_type_id, date_from, date_to, availability });
const types = (v: Record<string, unknown>[]) => v.forEach((o) => {
  for (const k of ["min_stay_arrival", "min_stay_through", "max_stay"]) if (k in o) assert.equal(typeof o[k], "number", `${k} must be a number`);
  for (const k of ["stop_sell", "closed_to_arrival", "closed_to_departure"]) if (k in o) assert.equal(typeof o[k], "boolean", `${k} must be a boolean`);
  if ("rate" in o) assert.match(String(o.rate), /^\d+\.\d{2}$/);
});
const noOverlap = (v: Record<string, unknown>[], key: string) => {
  const byKey = new Map<string, [string, string][]>();
  for (const o of v) byKey.set(String(o[key]), [...(byKey.get(String(o[key])) || []), [String(o.date_from), String(o.date_to)]]);
  for (const [, list] of byKey) { list.sort(); for (let i = 1; i < list.length; i++) assert.ok(list[i][0] > list[i - 1][1], "a plan/room appears twice for the same night"); }
};

// ------------------------------------------------------------------ Test 1 · Full sync
test("Test 1 · full sync: 2 payloads, varied hotel-like values, every restriction field on every object, merged ranges", () => {
  const nights: Night[] = []; const start = "2026-12-01";
  for (let i = 0; i < 500; i++) {
    const date = addDays(start, i); const dow = new Date(date + "T00:00:00Z").getUTCDay(); const weekend = dow === 5 || dow === 6;
    const season = date >= "2027-12-15" && date <= "2028-01-05";
    nights.push({ room_type_id: TWIN_ROOM, rate_plan_id: TWIN_BAR, date, availability: (i % 9 === 0) ? 6 : 8,
      rate: (season ? 18000 : weekend ? 14000 : 12000), min_stay: season ? 3 : weekend ? 2 : 1 });
    nights.push({ room_type_id: DOUBLE_ROOM, rate_plan_id: DOUBLE_BAR, date, availability: (i % 13 === 0) ? 0 : 1,
      rate: (season ? 21000 : weekend ? 16550 : 15000), min_stay: season ? 3 : 1, max_stay: season ? 14 : 0, stop_sell: date === "2027-12-31" });
  }
  const { availability, restrictions } = fullSyncValues(P, nights);
  // exactly two calls' worth of values: one array per endpoint
  assert.ok(availability.length > 2 && restrictions.length > 2, "values vary like a real hotel");
  for (const o of restrictions) {
    assert.deepEqual(Object.keys(o), ["property_id", "rate_plan_id", "date_from", "date_to", "rate", "min_stay_arrival", "min_stay_through",
      "max_stay", "closed_to_arrival", "closed_to_departure", "stop_sell"]);
  }
  for (const o of availability) assert.deepEqual(Object.keys(o), ["property_id", "room_type_id", "date_from", "date_to", "availability"]);
  types(restrictions); noOverlap(restrictions, "rate_plan_id"); noOverlap(availability, "room_type_id");
  // every one of the 500 nights covered for every plan/room, nothing outside the window
  const covered = (v: Record<string, unknown>[], key: string, id: string) => v.filter((o) => o[key] === id)
    .reduce((n, o) => n + (Date.parse(String(o.date_to)) - Date.parse(String(o.date_from))) / 864e5 + 1, 0);
  for (const id of [TWIN_BAR, DOUBLE_BAR]) assert.equal(covered(restrictions, "rate_plan_id", id), 500);
  for (const id of [TWIN_ROOM, DOUBLE_ROOM]) assert.equal(covered(availability, "room_type_id", id), 500);
  assert.equal(restrictions.find((o) => o.rate_plan_id === DOUBLE_BAR && o.date_from === "2027-12-31")?.stop_sell, true);
  // consecutive equal nights are merged (2 room types x 500 nights would be 1000 objects otherwise)
  assert.ok(restrictions.length < 600 && availability.length < 300);
});

test("Test 1 · full sync exact payload for a short window", () => {
  const n = (date: string, plan: string, room: string, availability: number, rate: number, min_stay: number): Night =>
    ({ room_type_id: room, rate_plan_id: plan, date, availability, rate, min_stay });
  const { availability, restrictions } = fullSyncValues(P, [
    n("2027-11-01", TWIN_BAR, TWIN_ROOM, 8, 10000, 1), n("2027-11-02", TWIN_BAR, TWIN_ROOM, 8, 10000, 1), n("2027-11-03", TWIN_BAR, TWIN_ROOM, 7, 12000, 2),
    n("2027-11-01", DOUBLE_BAR, DOUBLE_ROOM, 1, 15000, 1), n("2027-11-02", DOUBLE_BAR, DOUBLE_ROOM, 1, 15000, 1), n("2027-11-03", DOUBLE_BAR, DOUBLE_ROOM, 1, 15000, 1),
  ]);
  assert.deepEqual(availability, [
    A(DOUBLE_ROOM, "2027-11-01", "2027-11-03", 1),
    A(TWIN_ROOM, "2027-11-01", "2027-11-02", 8), A(TWIN_ROOM, "2027-11-03", "2027-11-03", 7),
  ]);
  const all = { max_stay: 0, closed_to_arrival: false, closed_to_departure: false, stop_sell: false };
  assert.deepEqual(restrictions, [
    R(DOUBLE_BAR, "2027-11-01", "2027-11-03", { rate: "150.00", min_stay_arrival: 1, min_stay_through: 1, ...all }),
    R(TWIN_BAR, "2027-11-01", "2027-11-02", { rate: "100.00", min_stay_arrival: 1, min_stay_through: 1, ...all }),
    R(TWIN_BAR, "2027-11-03", "2027-11-03", { rate: "120.00", min_stay_arrival: 2, min_stay_through: 2, ...all }),
  ]);
});

// ------------------------------------------------------------------ Test 2 · Single date, single rate
test("Test 2 · single date single rate: Twin BAR 22 Nov 2027 = 333, that night only", () => {
  assert.deepEqual(restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-22", rate_minor: 33300 }]),
    [R(TWIN_BAR, "2027-11-22", "2027-11-22", { rate: "333.00" })]);
  // To = From (what the screen sends when "To" is the same day) is still one night, never 22–23
  assert.deepEqual(restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-22", date_to: "2027-11-22", rate_minor: "33300" }]),
    [R(TWIN_BAR, "2027-11-22", "2027-11-22", { rate: "333.00" })]);
});

// ------------------------------------------------------------------ Test 3 · Single date, multiple rates
test("Test 3 · single date multiple rates: one call, Double BAR once (B&B not applicable)", () => {
  const rows = [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-21", rate_minor: 33300 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-25", rate_minor: 44400 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-25", rate_minor: 44400 },   // added twice by mistake → still once
  ];
  assert.deepEqual(restrictionValues(P, rows), [
    R(TWIN_BAR, "2027-11-21", "2027-11-21", { rate: "333.00" }),
    R(DOUBLE_BAR, "2027-11-25", "2027-11-25", { rate: "444.00" }),
  ]);
});

// ------------------------------------------------------------------ Test 4 · Multiple dates, multiple rates
test("Test 4 · multi date multi rate: one call with exact ranges and 312.66", () => {
  const expected = [
    R(TWIN_BAR, "2027-11-01", "2027-11-10", { rate: "241.00" }),
    R(DOUBLE_BAR, "2027-11-10", "2027-11-16", { rate: "312.66" }),
  ];
  assert.deepEqual(restrictionValues(P, [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-01", date_to: "2027-11-10", rate_minor: 24100 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-10", date_to: "2027-11-16", rate_minor: 31266 },
  ]), expected);
  // the same change typed night by night is merged back into the same two ranges
  const perNight = [];
  for (let i = 0; i < 10; i++) perNight.push({ rate_plan_id: TWIN_BAR, date_from: addDays("2027-11-01", i), rate_minor: 24100 });
  for (let i = 0; i < 7; i++) perNight.push({ rate_plan_id: DOUBLE_BAR, date_from: addDays("2027-11-10", i), rate_minor: 31266 });
  assert.deepEqual(restrictionValues(P, perNight), expected);
});

// ------------------------------------------------------------------ Test 5 · Min stay
test("Test 5 · min stay: one call, both min_stay_arrival and min_stay_through, integers", () => {
  const v = restrictionValues(P, [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-23", min_stay: 3 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-25", min_stay: "2" },          // form text → integer
  ]);
  assert.deepEqual(v, [
    R(TWIN_BAR, "2027-11-23", "2027-11-23", { min_stay_arrival: 3, min_stay_through: 3 }),
    R(DOUBLE_BAR, "2027-11-25", "2027-11-25", { min_stay_arrival: 2, min_stay_through: 2 }),
  ]);
  types(v);
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-23", min_stay: 0 }]));
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-23", min_stay: "1.5" }]));
});

// ------------------------------------------------------------------ Test 6 · Stop sell
test("Test 6 · stop sell: one call, boolean true", () => {
  const v = restrictionValues(P, [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-14", stop_sell: true },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-16", stop_sell: "true" },       // never sent as text
  ]);
  assert.deepEqual(v, [
    R(TWIN_BAR, "2027-11-14", "2027-11-14", { stop_sell: true }),
    R(DOUBLE_BAR, "2027-11-16", "2027-11-16", { stop_sell: true }),
  ]);
  types(v);
});

// ------------------------------------------------------------------ Test 7 · Multiple restrictions
test("Test 7 · multiple restrictions: one call, exact ranges, numbers and booleans", () => {
  const v = restrictionValues(P, [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-01", date_to: "2027-11-10", cta: true, ctd: false, max_stay: "4", min_stay: "1" },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-11-10", date_to: "2027-11-16", cta: "yes", min_stay: 2 },
  ]);
  assert.deepEqual(v, [
    R(TWIN_BAR, "2027-11-01", "2027-11-10", { min_stay_arrival: 1, min_stay_through: 1, max_stay: 4, closed_to_arrival: true, closed_to_departure: false }),
    R(DOUBLE_BAR, "2027-11-10", "2027-11-16", { min_stay_arrival: 2, min_stay_through: 2, closed_to_arrival: true }),
  ]);
  types(v);
  assert.equal(JSON.stringify(v).includes('"4"'), false);
});

// ------------------------------------------------------------------ Test 8 · Half-year
test("Test 8 · half-year: one call, both plans over 1 Dec 2027 – 1 May 2028", () => {
  const rows = [
    { rate_plan_id: TWIN_BAR, date_from: "2027-12-01", date_to: "2028-05-01", rate_minor: 43200, cta: false, ctd: false, min_stay: 2 },
    { rate_plan_id: DOUBLE_BAR, date_from: "2027-12-01", date_to: "2028-05-01", rate_minor: 34200, min_stay: 3 },
  ];
  assert.deepEqual(restrictionValues(P, rows), [
    R(TWIN_BAR, "2027-12-01", "2028-05-01", { rate: "432.00", min_stay_arrival: 2, min_stay_through: 2, closed_to_arrival: false, closed_to_departure: false }),
    R(DOUBLE_BAR, "2027-12-01", "2028-05-01", { rate: "342.00", min_stay_arrival: 3, min_stay_through: 3 }),
  ]);
  // Channex keeps 500 days: run on 1 Dec 2026 → last night 13 Apr 2028; the end is shortened (and reported), not split
  const c = clampToHorizon(rows, "2026-12-01");
  assert.equal(c.last, "2028-04-13");
  assert.deepEqual(restrictionValues(P, c.rows).map((o) => [o.date_from, o.date_to]), [["2027-12-01", "2028-04-13"], ["2027-12-01", "2028-04-13"]]);
  assert.equal(c.notes.length, 2);
});

// ------------------------------------------------------------------ Test 9 · Single date availability
test("Test 9 · single date availability: Twin 21 Nov = 7, Double 25 Nov = 0", () => {
  assert.deepEqual(availabilityValues(P, [
    { room_type_id: TWIN_ROOM, date_from: "2027-11-21", availability: 7 },
    { room_type_id: DOUBLE_ROOM, date_from: "2027-11-25", availability: "0" },
  ]), [A(TWIN_ROOM, "2027-11-21", "2027-11-21", 7), A(DOUBLE_ROOM, "2027-11-25", "2027-11-25", 0)]);
});

test("Test 9 · from a booking: only the booked room nights are sent (Twin 8→7 on 21 Nov, Double 1→0 on 25 Nov)", () => {
  const nights: Night[] = [];
  for (let i = 0; i < 10; i++) {
    const date = addDays("2027-11-18", i);
    nights.push({ room_type_id: TWIN_ROOM, rate_plan_id: TWIN_BAR, date, availability: date === "2027-11-21" ? 7 : 8, rate: 10000, min_stay: 1 });
    nights.push({ room_type_id: DOUBLE_ROOM, rate_plan_id: DOUBLE_BAR, date, availability: date === "2027-11-25" ? 0 : 1, rate: 10000, min_stay: 1 });
  }
  const touched = new Set([...stayNights("2027-11-21", "2027-11-22").map((d) => TWIN_ROOM + "|" + d),
    ...stayNights("2027-11-25", "2027-11-26").map((d) => DOUBLE_ROOM + "|" + d)]);
  assert.deepEqual(availabilityDelta(P, nights, touched), [A(DOUBLE_ROOM, "2027-11-25", "2027-11-25", 0), A(TWIN_ROOM, "2027-11-21", "2027-11-21", 7)]);
  assert.deepEqual(stayNights("2027-11-10", "2027-11-13"), ["2027-11-10", "2027-11-11", "2027-11-12"]);
});

test("availabilityDelta: exact YYYY-MM-DD still matches, a date with a time suffix matches, and room ids match case-insensitively", () => {
  const night = (room_type_id: string, date: string): Night =>
    ({ room_type_id, rate_plan_id: TWIN_BAR, date, availability: 7, rate: 10000, min_stay: 1 });
  const TWIN_UPPER = TWIN_ROOM.toUpperCase();
  const touchedExact = new Set([TWIN_ROOM + "|2027-04-14"]);
  const touchedLower = new Set([TWIN_ROOM.toLowerCase() + "|2027-04-14"]);
  assert.equal(nightDate("2027-04-14"), "2027-04-14");
  assert.equal(nightDate("2027-04-14T00:00:00.000Z"), "2027-04-14");
  assert.deepEqual(availabilityDelta(P, [night(TWIN_ROOM, "2027-04-14")], touchedExact), [A(TWIN_ROOM, "2027-04-14", "2027-04-14", 7)]);
  assert.deepEqual(availabilityDelta(P, [night(TWIN_ROOM, "2027-04-14T00:00:00.000Z")], touchedExact), [A(TWIN_ROOM, "2027-04-14T00:00:00.000Z", "2027-04-14T00:00:00.000Z", 7)]);
  assert.deepEqual(availabilityDelta(P, [night(TWIN_UPPER, "2027-04-14")], touchedLower), [A(TWIN_UPPER, "2027-04-14", "2027-04-14", 7)]);
});

// ------------------------------------------------------------------ Test 10 · Multiple date availability
test("Test 10 · multi date availability: merged date ranges, not single-date objects", () => {
  const expected = [A(TWIN_ROOM, "2027-11-10", "2027-11-16", 3), A(DOUBLE_ROOM, "2027-11-17", "2027-11-24", 4)];
  assert.deepEqual(availabilityValues(P, [
    { room_type_id: TWIN_ROOM, date_from: "2027-11-10", date_to: "2027-11-16", availability: 3 },
    { room_type_id: DOUBLE_ROOM, date_from: "2027-11-17", date_to: "2027-11-24", availability: 4 },
  ]), expected);
  const perNight = [];
  for (let i = 0; i < 7; i++) perNight.push({ room_type_id: TWIN_ROOM, date_from: addDays("2027-11-10", i), availability: 3 });
  for (let i = 0; i < 8; i++) perNight.push({ room_type_id: DOUBLE_ROOM, date_from: addDays("2027-11-17", i), availability: 4 });
  assert.deepEqual(availabilityValues(P, perNight), expected);
});

// ------------------------------------------------------------------ Test 11 · Booking receiving (Booking CRS)
test("Test 11 · booking revisions: stored and acknowledged by their Channex UUID v4, never the OTA reference", () => {
  const rev = { id: "5b1c1d7e-8f2a-4c3b-9d4e-1a2b3c4d5e6f", type: "booking_revision",
    attributes: { booking_id: "0d4f8a2c-6b1e-4f3a-8c2d-7e9f0a1b2c3d", unique_id: "BDC-1234567890", ota_reservation_code: "1234567890",
      property_id: P, status: "new" } };
  const p = revisionForImport(rev);
  assert.equal(p.booking_id, "0d4f8a2c-6b1e-4f3a-8c2d-7e9f0a1b2c3d");
  assert.equal(p.id, p.booking_id);                       // cx_import keys channex_bookings on booking_id / id
  assert.equal(p.revision_id, rev.id);                    // ack goes to /booking_revisions/<revision_id>/ack
  assert.equal((p as Record<string, unknown>).unique_id, "BDC-1234567890");   // kept only as the OTA reference
  assert.ok(isUuidV4(p.booking_id) && isUuidV4(p.revision_id));
  assert.throws(() => revisionForImport({ ...rev, attributes: { ...rev.attributes, booking_id: "BDC-1234567890" } }), /UUID v4/);
  assert.throws(() => revisionForImport({ ...rev, id: "12345" }), /UUID v4/);
  assert.equal(isUuidV4("9da9c2e3-9960-1a5d-a3ab-344b765e939a"), false);   // v1 is not v4
});

// ------------------------------------------------------------------ shared rules
test("rates are decimal strings and never lose cents", () => {
  assert.equal(minorToRate(31266), "312.66"); assert.equal(minorToRate(11100), "111.00"); assert.equal(minorToRate(5), "0.05");
  assert.throws(() => minorToRate(0));
});

test("same plan, overlapping rows: later row wins per field, no night twice, ranges merged", () => {
  const v = restrictionValues(P, [
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-01", date_to: "2027-11-10", rate_minor: 20000 },
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-05", date_to: "2027-11-06", min_stay: 2 },
    { rate_plan_id: TWIN_BAR, date_from: "2027-11-09", date_to: "2027-11-10", rate_minor: 25000 },
  ]);
  assert.deepEqual(v, [
    R(TWIN_BAR, "2027-11-01", "2027-11-04", { rate: "200.00" }),
    R(TWIN_BAR, "2027-11-05", "2027-11-06", { rate: "200.00", min_stay_arrival: 2, min_stay_through: 2 }),
    R(TWIN_BAR, "2027-11-07", "2027-11-08", { rate: "200.00" }),
    R(TWIN_BAR, "2027-11-09", "2027-11-10", { rate: "250.00" }),
  ]);
  noOverlap(v, "rate_plan_id");
});

test("bad input is rejected before anything is sent", () => {
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-20" }]), /at least one value/);
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-20", date_to: "2027-11-19", stop_sell: true }]), /before the start/);
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: "nope", date_from: "2027-11-20", stop_sell: true }]), /rate plan/);
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-20", stop_sell: "maybe" }]), /yes or no/);
  assert.throws(() => restrictionValues(P, [{ rate_plan_id: TWIN_BAR, date_from: "2027-11-20", max_stay: "four" }]), /whole number/);
  assert.throws(() => availabilityValues(P, [{ room_type_id: TWIN_ROOM, date_from: "2027-11-10", availability: -1 }]));
  assert.throws(() => restrictionValues(P, []), /at least one/);
});

test("task IDs and warnings are read from Channex responses", () => {
  assert.deepEqual(taskIds({ data: [{ id: "03854d5e-5234-43e9-b673-803e91bfe640", type: "task" }], meta: { message: "Success" } }), ["03854d5e-5234-43e9-b673-803e91bfe640"]);
  assert.deepEqual(taskIds({}), []);
  assert.deepEqual(responseWarnings({ meta: { message: "Success" }, data: [] }), []);
  assert.equal(responseWarnings({ meta: { warnings: [{ warning: { rate: ["must be greater than 0"] } }] } }).length, 1);
});

test("rate limit: 20 ARI calls per minute per property, then wait", () => {
  let t = 0; const lim = new AriLimiter(20, 60_000, () => t);
  for (let i = 0; i < 20; i++) assert.equal(lim.take(P), 0);
  assert.ok(lim.take(P) > 0);
  assert.equal(lim.take("other-property"), 0);
  t = 60_001; assert.equal(lim.take(P), 0);
});

test("retry: 429 and 5xx back off (Retry-After wins), 4xx fails at once", () => {
  assert.equal(retryDelayMs(429, 0, "3"), 3000);
  assert.equal(retryDelayMs(503, 1, null), 2000);
  assert.equal(retryDelayMs(422, 0, null), null);
  assert.equal(retryDelayMs(500, 5, null), null);
});

test("no Bed & Breakfast plans are created and no hardcoded test IDs live in the function", () => {
  const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8") + readFileSync(new URL("./ari.ts", import.meta.url), "utf8");
  assert.equal(/breakfast/i.test(src), false);
  for (const id of [P, TWIN_ROOM, DOUBLE_ROOM, TWIN_BAR, DOUBLE_BAR]) assert.equal(src.includes(id), false);
});
