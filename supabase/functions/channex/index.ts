// NammaStay · channex — two-way channel manager through Channex (white-label API)
//   POST {action:"setup", property_id, cx_property_id?}  owner/manager → create/link Channex property, room types, rate plans; first full push
//   POST {action:"full_sync", property_id}               owner/manager → Full sync: exactly 2 Channex calls (500 days availability, 500 days rates & restrictions)
//   POST {action:"sync",  property_id}                   owner/manager → the "Sync now" button: full sync (2 calls, same as full_sync), then a best-effort OTA bookings check
//   POST {action:"booking_changed", property_id, booking_id, before?:{bed_id,check_in_at,check_out_at}}
//                                                        owner/manager/front desk (anyone who can see the booking) → ONE availability call for the room nights of a booking that was
//                                                        just created / edited / cancelled: the nights it covers now AND the nights it covered before (`before`)
//   POST {action:"pull", property_id}                    owner/manager → check Channex for new / changed bookings only
//   POST {action:"plans", property_id}                   owner/manager → room types and rate plans as they are in Channex
//   POST {action:"restrictions", property_id, rows}      owner/manager → ONE Channex call with only the changed rate / min stay / stop sell values (ari.ts)
//   POST {action:"availability", property_id, rows}      owner/manager → ONE Channex call with the changed availability
//   POST {action:"iframe", property_id}                  owner/manager → link to Channex's "connect OTAs" screen (shown inside NammaStay)
//   POST {} + header x-cron-secret                        every few minutes: pull bookings; push ONLY the availability of nights whose bookings changed;
//                                                         a full sync at most once a day, off-peak (02:00–05:00 property time) — never a full sync on a timer
//   POST ?hook=1[&s=CHANNEX_WEBHOOK_SECRET]               Channex webhook (booking_new / booking_modification / booking_cancellation …) → pull that property
//   POST {action:"key_test"}                             NammaStay admin → check the saved Channex key works (044)
// Channex key: saved by a NammaStay admin in Admin → Channel manager (044, table cx_settings);
//   if none is saved, the secrets CHANNEX_API_KEY / CHANNEX_URL are used (default https://staging.channex.io). Also CRON_SECRET.
// Deploy: supabase functions deploy channex --no-verify-jwt
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  AriLimiter, availabilityDelta, availabilityValues, clampToHorizon, fullSyncValues, isUuid, responseWarnings, restrictionValues,
  retryDelayMs, revisionForImport, stayNights, taskIds, type Night,
} from "./ari.ts";
const limiter = new AriLimiter(20, 60_000);                          // Channex: 20 ARI calls / minute / property
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOOK_SECRET = Deno.env.get("CHANNEX_WEBHOOK_SECRET") ?? "";
const localDate = (tz: string, at: Date | string = new Date()) => {
  const d = new Date(at);
  if (Number.isNaN(+d)) return "";
  // formatToParts + en-US: always YYYY-MM-DD, even when ICU's en-CA `format()` is not ISO.
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz || "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const logBookingChanged = (fields: Record<string, unknown>) =>
  console.log("channex.booking_changed", JSON.stringify(fields));
const localHour = (tz: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz || "Asia/Kolkata", hour: "2-digit", hour12: false }).format(new Date()));

const URL_ = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ENV_CX = (Deno.env.get("CHANNEX_URL") ?? "https://staging.channex.io").replace(/\/$/, "");
const ENV_KEY = Deno.env.get("CHANNEX_API_KEY") ?? "";
let CX = ENV_CX; let KEY = ENV_KEY;
// Key saved from the admin screen (044) wins over the secrets; read fresh on every request.
async function loadKey() {
  CX = ENV_CX; KEY = ENV_KEY;
  const { data, error } = await admin.rpc("_cx_key");
  if (!error && data?.api_key) { KEY = String(data.api_key); CX = String(data.base_url || ENV_CX).replace(/\/$/, ""); }
}
const SECRET = Deno.env.get("CRON_SECRET") ?? "";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function cx(path: string, init: RequestInit = {}) {
  if (!KEY) throw new Error("Channex isn’t switched on yet — an admin from TheNammaStay adds the API key in Admin → Channel manager.");
  let r: Response; let body: any; let attempt = 0;
  for (;;) {                                                           // 429 / 5xx: back off and retry (Retry-After wins), never drop the update
    r = await fetch(CX + "/api/v1" + path, { ...init, headers: { "Content-Type": "application/json", "user-api-key": KEY, ...(init.headers ?? {}) } });
    body = await r.json().catch(() => ({}));
    const wait = r.ok ? null : retryDelayMs(r.status, attempt, r.headers.get("retry-after"));
    if (wait === null) break;
    attempt++; await sleep(wait);
  }
  if (!r.ok) {
    const d = body?.errors?.details; const msg = body?.errors?.title || `Channex error ${r.status}`;
    throw new Error(d ? `${msg}: ${typeof d === "string" ? d : JSON.stringify(d)}` : msg);
  }
  return body;
}
const rp = (v: number) => Math.max(0, Math.round(v));                 // paise (Channex takes the minimum currency unit)

// ---------------------------------------------------------------- setup: property + one room type & rate plan per group
async function setup(propertyId: string, existingCx?: string) {
  const { data: d, error } = await admin.rpc("cx_setup_data", { p_property: propertyId });
  if (error || !d) throw new Error(error?.message || "Property not found.");
  let cxProp = existingCx || d.link?.cx_property_id;
  if (!cxProp) {
    const res = await cx("/properties", { method: "POST", body: JSON.stringify({ property: {
      title: d.property.name, currency: "INR", country: "IN", timezone: d.property.timezone || "Asia/Kolkata",
      email: d.property.email || undefined, phone: d.property.phone || undefined, city: d.property.city || undefined, address: d.property.address || undefined } }) });
    cxProp = res.data.id;
  }
  const replacingProperty = !!d.link?.cx_property_id && d.link.cx_property_id !== cxProp;
  const known = Object.fromEntries((replacingProperty ? [] : d.maps || []).map((m: { group_key: string }) => [m.group_key, m]));
  const maps = [];
  // Channex refuses two room types with the same title: reuse the ones already in that property.
  const existing = await channexPlans(cxProp);
  const byTitle = new Map<string, { id: string; title: string }>(existing.rooms.map((r: { id: string; title: string }) => [r.title.trim().toLowerCase(), r]));
  const taken = new Set(Object.values(known).map((m) => (m as { cx_room_type_id?: string }).cx_room_type_id));
  for (const g of d.groups) {
    const m = known[g.group_key] || {};
    let rt = m.cx_room_type_id; let rpId = m.cx_rate_plan_id;
    if (!rt) {
      const found = byTitle.get(String(g.title).trim().toLowerCase());
      if (found && !taken.has(found.id)) { rt = found.id; rpId = rpId || existing.plans.find((p: { room_type_id: string; id: string }) => p.room_type_id === rt)?.id; }
    }
    if (rt) taken.add(rt);
    if (!rt) {
      let title = g.title; let n = 2;
      while (byTitle.has(String(title).trim().toLowerCase())) title = `${g.title} (${n++})`;
      const res = await cx("/room_types", { method: "POST", body: JSON.stringify({ room_type: {
        property_id: cxProp, title, count_of_rooms: g.count, occ_adults: g.occ_adults, occ_children: 0, occ_infants: 0,
        default_occupancy: Math.min(g.default_occupancy, g.occ_adults), room_kind: g.room_kind, capacity: g.room_kind === "dorm" ? g.capacity : null } }) });
      rt = res.data.id; taken.add(rt); byTitle.set(String(title).trim().toLowerCase(), { id: rt, title });
    } else {
      await cx(`/room_types/${rt}`, { method: "PUT", body: JSON.stringify({ room_type: { title: g.title, count_of_rooms: g.count, occ_adults: g.occ_adults,
        occ_children: 0, occ_infants: 0, default_occupancy: Math.min(g.default_occupancy, g.occ_adults) } }) }).catch(() => {});
    }
    if (!rpId) {
      const res = await cx("/rate_plans", { method: "POST", body: JSON.stringify({ rate_plan: {
        title: `${g.title} — Standard`.slice(0, 255), property_id: cxProp, room_type_id: rt, currency: "INR", sell_mode: "per_room", rate_mode: "manual",
        options: [{ occupancy: g.occ_adults, is_primary: true, rate: rp(g.rate_paise) }] } }) });
      rpId = res.data.id;
    }
    maps.push({ ...g, cx_room_type_id: rt, cx_rate_plan_id: rpId });
  }
  const { error: e2 } = await admin.rpc("cx_save_setup", { p_property: propertyId, p_cx_property: cxProp, p_maps: maps });
  if (e2) throw new Error(e2.message);
  return { cx_property_id: cxProp, rooms: maps.length };
}

// ---------------------------------------------------------------- push availability + prices + restrictions
// Builders live in ari.ts (unit-tested against the Channex certification scenarios).
// ONE request per call. Waits for the 20/min limiter, returns the Channex task IDs (needed for the certification form)
// and any warnings (Channex answers 200 OK even when it rejects some values).
async function post(path: "/availability" | "/restrictions", values: unknown[], cxProp = "") {
  if (!values.length) return { task_ids: [] as string[], warnings: [] as string[] };
  for (let wait = limiter.take(cxProp); wait > 0; wait = limiter.take(cxProp)) await sleep(wait);
  const res = await cx(path, { method: "POST", body: JSON.stringify({ values }) });
  return { task_ids: taskIds(res), warnings: responseWarnings(res) };
}
const warnText = (w: string[]) => (w.length ? `Channex rejected part of the update: ${w.slice(0, 3).join("; ")}` : null);
// Full sync: every restriction (rate, min stay, stop sell) and availability for the next days, one call per kind.
// Rooms deleted (or regrouped) in NammaStay: forget them and take them off Channex too, so they stop being sold.
async function pruneDeleted(propertyId: string, cxProp: string) {
  const { data } = await admin.rpc("cx_prune", { p_property: propertyId });
  for (const g of (data || []) as { cx_room_type_id?: string; cx_rate_plan_id?: string }[]) {
    if (g.cx_rate_plan_id) await cx(`/rate_plans/${g.cx_rate_plan_id}`, { method: "DELETE" }).catch(() => {});
    if (g.cx_room_type_id) {
      await cx(`/room_types/${g.cx_room_type_id}`, { method: "DELETE" }).catch(async () => {
        // Channex won't delete a room type that has bookings: close it instead (0 available).
        const days = Array.from({ length: 500 }, (_, i) => new Date(Date.now() + i * 864e5).toISOString().slice(0, 10));
        await post("/availability", [{ property_id: cxProp, room_type_id: g.cx_room_type_id, date_from: days[0], date_to: days[499], availability: 0 }], cxProp).catch(() => {});
      });
    }
  }
}

// Nights NammaStay would send (cx_ari), limited to rooms / plans that exist in the linked Channex property.
async function nightsFor(propertyId: string, cxProp: string, days = 500) {
  const { data, error } = await admin.rpc("cx_ari", { p_property: propertyId, p_days: Math.min(500, Math.max(1, days)) });
  if (error) throw new Error(error.message);
  // Rooms mapped to a different / deleted Channex property make Channex answer "Not found room_type": send only what exists there.
  const { rooms, plans } = await channexPlans(cxProp);
  const roomIds = new Set(rooms.map((r: { id: string }) => String(r.id || "").toLowerCase()));
  const planIds = new Set(plans.map((p: { id: string }) => String(p.id || "").toLowerCase()));
  const nights = ((data || []) as Night[]).filter((n) =>
    roomIds.has(String(n.room_type_id || "").toLowerCase()) && planIds.has(String(n.rate_plan_id || "").toLowerCase()));
  if (!nights.length && (data || []).length) {
    throw new Error("None of your NammaStay rooms are linked to room types in this Channex property. Tap “Update rooms”, or use the Channex screen for rates and availability.");
  }
  return nights;
}

// Full sync = exactly 2 Channex calls: 1 x availability (all rooms, 500 days), 1 x rates & restrictions (all plans, 500 days).
async function push(propertyId: string, cxProp: string, opts: { prune?: boolean } = {}) {
  if (opts.prune !== false) await pruneDeleted(propertyId, cxProp);
  const nights = await nightsFor(propertyId, cxProp);
  const { availability, restrictions } = fullSyncValues(cxProp, nights);
  const a = await post("/availability", availability, cxProp);
  const r = await post("/restrictions", restrictions, cxProp);
  const warnings = [...a.warnings, ...r.warnings];
  await admin.rpc("cx_mark", { p_property: propertyId, p_kind: "push", p_error: warnText(warnings) });
  return { availability_updates: availability.length, price_updates: restrictions.length,
    task_ids: { availability: a.task_ids, restrictions: r.task_ids }, warnings };
}

// ONE availability call for the given room nights ("<cx_room_type_id>|<YYYY-MM-DD>"): current values from cx_ari, nothing else.
async function pushRoomNights(propertyId: string, cxProp: string, touched: Set<string>, days = 500) {
  if (!touched.size) return { availability_updates: 0, task_ids: { availability: [] as string[] }, warnings: [] as string[], values: [] as unknown[] };
  let values = availabilityDelta(cxProp, await nightsFor(propertyId, cxProp, days), touched);
  const fallbackNote = "Posted from the full availability calendar after the first lookup missed these nights.";
  if (!values.length) {
    // Retry once without the Channex room/plan filter — the booking's night (e.g. Twin Room) may still be in cx_ari.
    const { data, error } = await admin.rpc("cx_ari", { p_property: propertyId, p_days: 500 });
    if (error) throw new Error(error.message);
    values = availabilityDelta(cxProp, (data || []) as Night[], touched);
    if (values.length) {
      const a = await post("/availability", values, cxProp);
      const warnings = [fallbackNote, ...a.warnings];
      await admin.rpc("cx_mark", { p_property: propertyId, p_kind: "push", p_error: warnText(warnings) });
      return { availability_updates: values.length, task_ids: { availability: a.task_ids }, warnings, values };
    }
  }
  if (!values.length) {                                          // keys didn't match cx_ari (shouldn't happen) — don't pretend we posted
    const warning = "The changed nights were not in the availability window. Tap Sync now on OTA sync.";
    return { availability_updates: 0, task_ids: { availability: [] as string[] },
      warnings: [warning], warning, values: [] as unknown[] };
  }
  const a = await post("/availability", values, cxProp);
  await admin.rpc("cx_mark", { p_property: propertyId, p_kind: "push", p_error: warnText(a.warnings) });
  return { availability_updates: values.length, task_ids: { availability: a.task_ids }, warnings: a.warnings, values };
}

// A booking was created / edited / cancelled in the owner UI: re-send availability for the nights it covers now and the nights it
// covered before (an edit that moves dates must free the old nights too). Beds that Channex doesn't sell are ignored.
async function pushBookingChange(propertyId: string, cxProp: string, tz: string,
  now: { bed_id: string; check_in_at: string; check_out_at: string } | null,
  before: { bed_id?: string; check_in_at?: string; check_out_at?: string } | null) {
  const { data: maps } = await admin.from("channex_room_map").select("bed_ids, cx_room_type_id, room_id").eq("property_id", propertyId);
  const roomOfBed = new Map<string, string>();
  for (const m of maps || []) for (const b of m.bed_ids || []) if (m.cx_room_type_id) roomOfBed.set(b, m.cx_room_type_id);
  const touched = new Set<string>();
  const unmapped: string[] = [];
  for (const st of [now, before]) {
    if (!st?.bed_id || !st.check_in_at || !st.check_out_at) continue;
    const room = roomOfBed.get(st.bed_id);
    if (!room) { unmapped.push(st.bed_id); continue; }
    // localDate accepts ISO instants with Z or +00:00 (and Postgres "timestamp with time zone" text).
    for (const d of stayNights(localDate(tz, st.check_in_at), localDate(tz, st.check_out_at))) touched.add(room + "|" + d);
  }
  if (!touched.size) {
    logBookingChanged({ property_id: propertyId, current_bed: now?.bed_id ?? null, before_bed: before?.bed_id ?? null,
      touched_size: 0, values_len: 0, task_ids_len: 0, warnings_len: 1, outcome: "unmapped" });
    return { availability_updates: 0, task_ids: { availability: [] as string[] }, warnings: [] as string[], values: [] as unknown[],
      unmapped: true, warning: "This bed isn’t linked on the channel manager. On OTA sync, tap Update rooms, then save the booking again." };
  }
  const today = localDate(tz);
  let max = today;
  for (const k of touched) { const d = k.split("|")[1]; if (d > max) max = d; }
  const days = Math.min(500, Math.max(2, Math.round((Date.parse(max + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 864e5) + 2));
  const r = await pushRoomNights(propertyId, cxProp, touched, days);
  const out = unmapped.length ? { ...r, warning: "One of the beds isn’t in the channel-manager map. Tap Update rooms so availability counts stay exact." } : r;
  logBookingChanged({ property_id: propertyId, current_bed: now?.bed_id ?? null, before_bed: before?.bed_id ?? null,
    touched_size: touched.size, days, values_len: Array.isArray(r.values) ? r.values.length : 0,
    task_ids_len: r.task_ids?.availability?.length ?? 0, warnings_len: (r.warnings?.length ?? 0) + (unmapped.length ? 1 : 0),
    outcome: (Array.isArray(r.values) && r.values.length) ? "posted" : "empty_delta" });
  return out;
}

// Booking-driven delta: availability only, only for the nights of bookings changed since the last push (one call).
// Returns null when the change can't be pinned to bookings (rate rules, beds, blocks, deleted bookings) → caller full-syncs.
async function pushBookingDelta(propertyId: string, cxProp: string, since: string | null, tz: string) {
  if (!since) return null;
  const { data: changed, error } = await admin.from("bookings").select("bed_id, check_in_at, check_out_at")
    .eq("property_id", propertyId).gt("updated_at", since).limit(500);
  if (error || !changed?.length) return null;
  const { data: maps } = await admin.from("channex_room_map").select("bed_ids, cx_room_type_id").eq("property_id", propertyId);
  const roomOfBed = new Map<string, string>();
  for (const m of maps || []) for (const b of m.bed_ids || []) if (m.cx_room_type_id) roomOfBed.set(b, m.cx_room_type_id);
  const touched = new Set<string>();
  for (const b of changed) {
    const room = roomOfBed.get(b.bed_id); if (!room) continue;          // bed not sold on Channex
    for (const d of stayNights(localDate(tz, b.check_in_at), localDate(tz, b.check_out_at))) touched.add(room + "|" + d);
  }
  if (!touched.size) {                                                // only beds Channex doesn't sell changed: nothing to send
    await admin.rpc("cx_mark", { p_property: propertyId, p_kind: "push", p_error: null });
    return { availability_updates: 0, task_ids: { availability: [] as string[] }, warnings: [] as string[] };
  }
  const values = availabilityDelta(cxProp, await nightsFor(propertyId, cxProp), touched);
  const a = await post("/availability", values, cxProp);
  await admin.rpc("cx_mark", { p_property: propertyId, p_kind: "push", p_error: warnText(a.warnings) });
  return { availability_updates: values.length, task_ids: { availability: a.task_ids }, warnings: a.warnings };
}

// Rate plans and room types as they exist in Channex (for the rates / availability screen).
async function channexPlans(cxProp: string) {
  const [rt, rpl] = await Promise.all([
    cx(`/room_types?filter[property_id]=${cxProp}&pagination[limit]=100`),
    cx(`/rate_plans?filter[property_id]=${cxProp}&pagination[limit]=100`),
  ]);
  const rooms = (rt.data || []).map((r: { id: string; attributes?: { title?: string } }) => ({ id: r.id, title: r.attributes?.title || r.id }));
  const title = Object.fromEntries(rooms.map((r: { id: string; title: string }) => [r.id, r.title]));
  const plans = (rpl.data || []).map((p: { id: string; attributes?: { title?: string; room_type_id?: string; currency?: string } }) => ({
    id: p.id, title: p.attributes?.title || p.id, room_type_id: p.attributes?.room_type_id || "", room: title[p.attributes?.room_type_id || ""] || "", currency: p.attributes?.currency || "",
  }));
  return { rooms, plans };
}

// ---------------------------------------------------------------- pull OTA bookings (feed) → NammaStay, then acknowledge
async function pull(cxProp?: string) {
  let saved = 0; const problems: string[] = []; const acked: { booking_id: string; revision_id: string; status: string }[] = [];
  for (let page = 0; page < 10; page++) {
    const q = `/booking_revisions/feed?order[inserted_at]=asc${cxProp ? `&filter[property_id]=${cxProp}` : ""}`;
    const res = await cx(q);
    const list = res.data || [];
    if (!list.length) break;
    for (const rev of list) {
      const a = rev.attributes || {};
      const { data: pid } = await admin.rpc("cx_property_for", { p_cx_property: a.property_id });
      if (!pid) continue;                                              // not ours / switched off: leave unacknowledged
      let p_rev;                                                       // Channex booking + revision IDs are UUID v4; never the OTA's "BDC-…" reference
      try { p_rev = revisionForImport(rev); } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); continue; }
      const { data: r, error } = await admin.rpc("cx_import", { p_property: pid, p_rev });
      if (error) { problems.push(error.message); continue; }           // not saved → don't ack; Channex will send it again
      try { await cx(`/booking_revisions/${p_rev.revision_id}/ack`, { method: "POST" }); }
      catch (e) { problems.push(`Could not acknowledge booking revision ${p_rev.revision_id}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)); continue; }   // one bad ack must not stop the rest
      saved++; acked.push({ booking_id: p_rev.booking_id, revision_id: p_rev.revision_id, status: String(a.status || "") });
      if (r?.problem) problems.push(r.problem);
    }
    if (list.length < 10) break;
  }
  return { saved, problems, acked };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  await loadKey();
  // -------- cron
  if (SECRET && req.headers.get("x-cron-secret") === SECRET) {
    const out: unknown[] = [];
    try { out.push({ pull: await pull() }); } catch (e) { out.push({ pull_error: String(e) }); }
    const { data: due } = await admin.rpc("cx_links_due");
    for (const l of due || []) {
      if (!l.push) continue;
      try {
        const { data: link } = await admin.from("channex_links").select("dirty_at, last_push_at").eq("property_id", l.property_id).maybeSingle();
        const { data: prop } = await admin.from("properties").select("timezone").eq("id", l.property_id).maybeSingle();
        const tz = prop?.timezone || "Asia/Kolkata";
        const dirty = !link?.last_push_at || (link?.dirty_at && link.dirty_at > link.last_push_at);
        if (dirty) {
          // Something changed in NammaStay: send only what changed (availability of the booked nights).
          const delta = await pushBookingDelta(l.property_id, l.cx_property_id, link?.last_push_at ?? null, tz);
          out.push({ property: l.property_id, ...(delta ?? (await push(l.property_id, l.cx_property_id))) });
        } else if (localHour(tz) >= 2 && localHour(tz) < 5) {
          // Daily safety full sync (allowed once / 24h), only off-peak.
          out.push({ property: l.property_id, daily: true, ...(await push(l.property_id, l.cx_property_id)) });
        }
      } catch (e) { await admin.rpc("cx_mark", { p_property: l.property_id, p_kind: "push", p_error: String(e instanceof Error ? e.message : e) }); }
    }
    return json({ ok: true, out });
  }
  // -------- Channex webhook (booking events): fetch the new revisions for that property and acknowledge them
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.get("hook") === "1") {
    if (HOOK_SECRET && reqUrl.searchParams.get("s") !== HOOK_SECRET) return json({ error: "Forbidden" }, 403);
    const evt = await req.json().catch(() => ({}));
    const cxProp = String(evt?.property_id || evt?.payload?.property_id || "");
    if (!isUuid(cxProp)) return json({ ok: true, ignored: true });
    const { data: pid } = await admin.rpc("cx_property_for", { p_cx_property: cxProp });
    if (!pid) return json({ ok: true, ignored: true });
    try {
      const pulled = await pull(cxProp);
      await admin.rpc("cx_mark", { p_property: pid, p_kind: "pull", p_error: null });
      return json({ ok: true, saved: pulled.saved });
    } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 500); }
  }
  // -------- staff
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return json({ error: "Please sign in." }, 401);
  const user = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const body = await req.json().catch(() => ({}));
  if (body.action === "key_test") {                                                    // TheNammaStay admins only (044)
    const { data: isAdmin } = await user.rpc("is_platform_admin");
    if (isAdmin !== true) return json({ error: "Only TheNammaStay admins can do this." }, 403);
    try {
      const r = await cx("/properties?pagination[page]=1&pagination[limit]=100");
      return json({ ok: true, live: CX.includes("app.channex.io"), properties: (r.data || []).map((p: { id: string; attributes?: { title?: string } }) => ({ id: p.id, title: p.attributes?.title || "" })) });
    } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
  }
  if (body.action === "booking_changed") {                                              // booking saved in the app → push its nights now
    try {
      if (!isUuid(body.property_id)) {
        logBookingChanged({ property_id: body.property_id ?? null, booking_id: body.booking_id ?? null, outcome: "invalid_property" });
        return json({ error: "Invalid property." }, 400);
      }
      const { data: link, error: linkErr } = await admin.from("channex_links").select("cx_property_id, enabled").eq("property_id", body.property_id).maybeSingle();
      if (!link?.cx_property_id || !link.enabled) {
        logBookingChanged({ property_id: body.property_id, booking_id: body.booking_id ?? null, link_ok: false,
          enabled: link?.enabled ?? null, skipped_reason: "Channel manager not connected.",
          link_error: linkErr?.message ?? null, outcome: "skipped" });
        return json({ ok: true, skipped: "Channel manager not connected." });
      }
      // Allowed: owner / manager of the property, or anyone who can see this booking (RLS) — front desk saves bookings too.
      const { error: notOwnerManager } = await user.rpc("cx_status", { p_property: body.property_id });
      let visible = false;
      if (isUuid(body.booking_id)) {
        const { data: seen } = await user.from("bookings").select("id").eq("id", body.booking_id).eq("property_id", body.property_id).maybeSingle();
        visible = !!seen;
      }
      if (notOwnerManager && !visible) {
        logBookingChanged({ property_id: body.property_id, booking_id: body.booking_id ?? null, link_ok: true,
          enabled: true, outcome: "not_allowed" });
        return json({ error: "Not allowed." }, 403);
      }
      let current: { bed_id: string; check_in_at: string; check_out_at: string } | null = null;   // null when the booking was deleted
      if (isUuid(body.booking_id)) {
        const { data: row } = await admin.from("bookings").select("bed_id, check_in_at, check_out_at, property_id").eq("id", body.booking_id).maybeSingle();
        if (row && row.property_id === body.property_id) current = row;
      }
      const { data: prop } = await admin.from("properties").select("timezone").eq("id", body.property_id).maybeSingle();
      const r = await pushBookingChange(body.property_id, link.cx_property_id, prop?.timezone || "Asia/Kolkata", current, body.before ?? null);
      logBookingChanged({ property_id: body.property_id, booking_id: body.booking_id ?? null, link_ok: true, enabled: true,
        current_bed: current?.bed_id ?? null, before_bed: body.before?.bed_id ?? null,
        values_len: Array.isArray(r.values) ? r.values.length : 0,
        task_ids_len: r.task_ids?.availability?.length ?? 0, warnings_len: r.warnings?.length ?? 0,
        skipped_reason: null, outcome: ("unmapped" in r && r.unmapped) ? "unmapped" : (Array.isArray(r.values) && r.values.length ? "posted" : "empty_delta") });
      return json({ ok: true, ...r });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logBookingChanged({ property_id: body.property_id ?? null, booking_id: body.booking_id ?? null, outcome: "error" });
      await admin.rpc("cx_mark", { p_property: body.property_id, p_kind: "push", p_error: msg });
      return json({ error: msg }, 400);
    }
  }
  const { error: roleErr } = await user.rpc("cx_status", { p_property: body.property_id });     // owner / manager only
  if (roleErr) return json({ error: roleErr.message }, 403);
  try {
    if (body.action === "setup") {
      const s = await setup(body.property_id, body.cx_property_id || undefined);
      const p = await push(body.property_id, s.cx_property_id);
      return json({ ok: true, ...s, ...p });
    }
    const { data: d } = await admin.rpc("cx_setup_data", { p_property: body.property_id });
    const cxProp = d?.link?.cx_property_id;
    if (!cxProp) throw new Error("Set up the channel manager first.");
    if (body.action === "full_sync") {                                 // the Full sync button: exactly 2 calls, nothing else
      return json({ ok: true, ...(await push(body.property_id, cxProp, { prune: false })) });
    }
    if (body.action === "sync") {                                      // "Sync now" on the OTA page: the 2-call full sync FIRST, then a best-effort bookings check
      const pushed = await push(body.property_id, cxProp, { prune: false });   // never deletes Channex rooms / plans from a button press
      let pulled: { saved: number; problems: string[] } = { saved: 0, problems: [] };
      try { pulled = await pull(cxProp); await admin.rpc("cx_mark", { p_property: body.property_id, p_kind: "pull", p_error: null }); }
      catch (e) { pulled = { saved: 0, problems: [`Bookings check failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)] }; }
      return json({ ok: true, saved: pulled.saved, problems: pulled.problems, ...pushed });
    }
    if (body.action === "plans") return json({ ok: true, cx_property_id: cxProp, ...(await channexPlans(cxProp)) });
    if (body.action === "pull") {
      const pulled = await pull(cxProp);
      await admin.rpc("cx_mark", { p_property: body.property_id, p_kind: "pull", p_error: null });
      return json({ ok: true, ...pulled });
    }
    // One save = one Channex call containing only the values that were changed.
    // All rows of a save are merged (no duplicate plan/night, consecutive nights → one range) into ONE request.
    if (body.action === "restrictions" || body.action === "availability") {
      const today = localDate(d?.property?.timezone || "Asia/Kolkata");
      const { rows, notes } = clampToHorizon((Array.isArray(body.rows) ? body.rows : []) as any[], today);
      const values = body.action === "restrictions" ? restrictionValues(cxProp, rows) : availabilityValues(cxProp, rows);
      const res = await post(body.action === "restrictions" ? "/restrictions" : "/availability", values, cxProp);
      await admin.rpc("cx_mark", { p_property: body.property_id, p_kind: "push", p_error: warnText(res.warnings) });
      return json({ ok: true, sent: values.length, task_ids: res.task_ids, warnings: res.warnings, notes, values });
    }
    if (body.action === "iframe") {
      const t = await cx("/auth/one_time_token", { method: "POST", body: JSON.stringify({ one_time_token: { property_id: cxProp } }) });
      const token = t?.data?.token;
      if (!token) throw new Error("Channex didn’t return a token.");
      return json({ url: `${CX}/auth/exchange?oauth_session_key=${encodeURIComponent(token)}&app_mode=headless&redirect_to=/channels&property_id=${cxProp}` });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await admin.rpc("cx_mark", { p_property: body.property_id, p_kind: "push", p_error: msg });
    return json({ error: msg }, 400);
  }
});
