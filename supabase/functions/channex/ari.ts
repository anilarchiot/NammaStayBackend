// Builds the exact JSON bodies Channex expects for availability and rate/restriction updates.
// Pure functions (no network) so the certification scenarios can be unit-tested:
//   node --experimental-strip-types --test supabase/functions/channex/ari.test.ts
// Channex certification rules (results of 6 Nov and 23 Nov 2026):
//   - one save = ONE call; every row of the save is merged into that call's `values`
//   - date ranges (date_from / date_to), consecutive nights with the same values merged into one range
//   - never the same rate plan / room twice for the same night (a later row wins)
//   - the exact nights asked for: a single-night change is date_from = date_to (never the next day too)
//   - integers for min_stay_arrival / min_stay_through / max_stay, booleans for stop_sell / closed_to_*,
//     decimal-string rates ("312.66"); strings like "4" or "true" from a form are converted, never sent as text
//   - a minimum stay sets BOTH min_stay_arrival and min_stay_through
//   - full sync: one availability call + one restrictions call, every restriction field on every object

export type RestrictionRow = {
  rate_plan_id: string; date_from: string; date_to?: string | null;
  rate_minor?: number | string | null;            // minor currency units (cents / paise)
  min_stay?: number | string | null;              // sets min_stay_arrival AND min_stay_through
  min_stay_arrival?: number | string | null; min_stay_through?: number | string | null;
  max_stay?: number | string | null;
  stop_sell?: boolean | string | null; cta?: boolean | string | null; ctd?: boolean | string | null;
};
export type AvailabilityRow = { room_type_id: string; date_from: string; date_to?: string | null; availability: number | string };
export type Night = {
  room_type_id: string; rate_plan_id: string; date: string; availability: number; rate: number; min_stay: number;
  min_stay_through?: number | null; max_stay?: number | null; stop_sell?: boolean | null; cta?: boolean | null; ctd?: boolean | null;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_NIGHTS_PER_SAVE = 50_000;            // guard against a runaway range (500 days x 100 plans)
export const HORIZON_DAYS = 500;                // Channex keeps ARI for 500 days from today
const present = (v: unknown) => v !== undefined && v !== null && v !== "";

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export const isUuidV4 = (v: unknown): v is string => typeof v === "string" && UUID_V4.test(v);

export function minorToRate(minor: number): string {
  if (!Number.isInteger(minor) || minor <= 0) throw new Error("The rate must be greater than 0.");
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

// "4" → 4 ; 4 → 4 ; "4.5" / "abc" / 4.5 → error. Never lets a string through.
export function toInt(v: unknown, label: string, min: number): number {
  const n = typeof v === "string" ? (v.trim() === "" ? NaN : Number(v.trim())) : typeof v === "number" ? v : NaN;
  if (!Number.isInteger(n) || n < min) throw new Error(`${label} must be a whole number of ${min} or more.`);
  return n;
}
// true / "true" / "yes" / "1" → true ; false / "false" / "no" / "0" → false
export function toBool(v: unknown, label: string): boolean {
  if (typeof v === "boolean") return v;
  const s = String(v).trim().toLowerCase();
  if (["true", "yes", "1"].includes(s)) return true;
  if (["false", "no", "0"].includes(s)) return false;
  throw new Error(`${label} must be yes or no.`);
}

export const addDays = (d: string, n: number) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const nextDay = (d: string) => addDays(d, 1);

function nightsOf(row: { date_from: string; date_to?: string | null }, label: string): string[] {
  if (!DATE.test(row.date_from || "")) throw new Error(`${label}: choose a valid start date.`);
  const to = row.date_to || row.date_from;
  if (!DATE.test(to)) throw new Error(`${label}: choose a valid end date.`);
  if (to < row.date_from) throw new Error(`${label}: the end date is before the start date.`);
  const out: string[] = [];
  for (let d = row.date_from; d <= to; d = nextDay(d)) { out.push(d); if (out.length > HORIZON_DAYS + 400) throw new Error(`${label}: the date range is too long.`); }
  return out;
}

// Restriction fields in the order Channex documents them (keeps payloads stable for tests and logs).
const R_FIELDS = ["rate", "min_stay_arrival", "min_stay_through", "max_stay", "closed_to_arrival", "closed_to_departure", "stop_sell"] as const;
type Fields = Partial<Record<(typeof R_FIELDS)[number], string | number | boolean>>;

function rowFields(r: RestrictionRow, label: string): Fields {
  const f: Fields = {};
  if (present(r.rate_minor)) f.rate = minorToRate(toInt(r.rate_minor, `${label}: rate`, 1));
  if (present(r.min_stay)) { const n = toInt(r.min_stay, `${label}: minimum stay`, 1); f.min_stay_arrival = n; f.min_stay_through = n; }
  if (present(r.min_stay_arrival)) f.min_stay_arrival = toInt(r.min_stay_arrival, `${label}: minimum stay on arrival`, 1);
  if (present(r.min_stay_through)) f.min_stay_through = toInt(r.min_stay_through, `${label}: minimum stay through`, 1);
  if (present(r.max_stay)) f.max_stay = toInt(r.max_stay, `${label}: maximum stay`, 0);
  if (present(r.cta)) f.closed_to_arrival = toBool(r.cta, `${label}: closed to arrival`);
  if (present(r.ctd)) f.closed_to_departure = toBool(r.ctd, `${label}: closed to departure`);
  if (present(r.stop_sell)) f.stop_sell = toBool(r.stop_sell, `${label}: stop sell`);
  if (!Object.keys(f).length) throw new Error(`${label}: set at least one value to change.`);
  return f;
}

// Lay every row onto a (key, night) grid — later rows win per field — then merge consecutive nights with identical
// values back into date ranges. Result: no duplicate key/night, merged ranges, exactly the nights asked for.
function collapse<V extends Record<string, unknown>>(cells: Map<string, Map<string, V>>, order: string[]) {
  const out: { key: string; date_from: string; date_to: string; v: V }[] = [];
  for (const key of order) {
    const nights = cells.get(key)!;
    let cur: { key: string; date_from: string; date_to: string; v: V } | null = null; let curJson = "";
    for (const d of [...nights.keys()].sort()) {
      const v = nights.get(d)!; const j = JSON.stringify(v);
      if (cur && j === curJson && nextDay(cur.date_to) === d) cur.date_to = d;
      else { cur = { key, date_from: d, date_to: d, v }; curJson = j; out.push(cur); }
    }
  }
  return out;
}

export function restrictionValues(propertyId: string, rows: RestrictionRow[]) {
  if (!isUuid(propertyId)) throw new Error("Invalid Channex property ID.");
  if (!Array.isArray(rows) || !rows.length) throw new Error("Add at least one change.");
  const cells = new Map<string, Map<string, Fields>>(); const order: string[] = []; let total = 0;
  rows.forEach((r, i) => {
    const label = `Change ${i + 1}`;
    if (!isUuid(r?.rate_plan_id)) throw new Error(`${label}: choose a rate plan.`);
    const f = rowFields(r, label);
    if (!cells.has(r.rate_plan_id)) { cells.set(r.rate_plan_id, new Map()); order.push(r.rate_plan_id); }
    const plan = cells.get(r.rate_plan_id)!;
    for (const d of nightsOf(r, label)) {
      plan.set(d, { ...(plan.get(d) || {}), ...f });
      if (++total > MAX_NIGHTS_PER_SAVE) throw new Error("Too many nights in one save; split it up.");
    }
  });
  return collapse(cells, order).map(({ key, date_from, date_to, v }) => {
    const o: Record<string, unknown> = { property_id: propertyId, rate_plan_id: key, date_from, date_to };
    for (const k of R_FIELDS) if (k in v) o[k] = v[k];
    return o;
  });
}

export function availabilityValues(propertyId: string, rows: AvailabilityRow[]) {
  if (!isUuid(propertyId)) throw new Error("Invalid Channex property ID.");
  if (!Array.isArray(rows) || !rows.length) throw new Error("Add at least one change.");
  const cells = new Map<string, Map<string, { availability: number }>>(); const order: string[] = [];
  rows.forEach((r, i) => {
    const label = `Change ${i + 1}`;
    if (!isUuid(r?.room_type_id)) throw new Error(`${label}: choose a room.`);
    const availability = toInt(r.availability, `${label}: rooms available`, 0);
    if (!cells.has(r.room_type_id)) { cells.set(r.room_type_id, new Map()); order.push(r.room_type_id); }
    const room = cells.get(r.room_type_id)!;
    for (const d of nightsOf(r, label)) room.set(d, { availability });
  });
  return collapse(cells, order).map(({ key, date_from, date_to, v }) => ({ property_id: propertyId, room_type_id: key, date_from, date_to, availability: v.availability }));
}

// Keep a save inside Channex's 500-day window (staging rejects later nights with a warning).
// Returns the rows cut to `lastDay` and a note for the screen when something was shortened.
export function clampToHorizon<T extends { date_from: string; date_to?: string | null }>(rows: T[], today: string) {
  const last = addDays(today, HORIZON_DAYS - 1); const notes: string[] = [];
  const kept = rows.flatMap((r) => {
    const to = r.date_to || r.date_from;
    if (r.date_from > last) { notes.push(`${r.date_from} is more than ${HORIZON_DAYS} days ahead and was not sent.`); return []; }
    if (to > last) { notes.push(`End date ${to} shortened to ${last} (Channex keeps ${HORIZON_DAYS} days).`); return [{ ...r, date_to: last }]; }
    return [r];
  });
  return { rows: kept, notes, last };
}

// Merge consecutive nights of one key that carry identical values into date ranges.
function merge<T extends Record<string, unknown>>(nights: Night[], keyOf: (n: Night) => string, value: (n: Night) => T) {
  const sorted = [...nights].sort((a, b) => keyOf(a).localeCompare(keyOf(b)) || a.date.localeCompare(b.date));
  const out: Record<string, unknown>[] = []; let lastKey = ""; let lastVal = ""; let last: Record<string, unknown> | null = null;
  for (const n of sorted) {
    const k = keyOf(n); const v = value(n); const val = JSON.stringify(v);
    if (last && k === lastKey && val === lastVal && nextDay(last.date_to as string) === n.date) last.date_to = n.date;
    else {
      const { property_id, ...rest } = v as Record<string, unknown>;
      const idKey = "room_type_id" in rest ? "room_type_id" : "rate_plan_id";
      const { [idKey]: id, ...vals } = rest;
      last = { property_id, [idKey]: id, date_from: n.date, date_to: n.date, ...vals };
      out.push(last); lastKey = k; lastVal = val;
    }
  }
  return out;
}

// Full sync: exactly two payloads — availability for every room, and every declared restriction
// (rate, min_stay_arrival, min_stay_through, max_stay, closed_to_arrival, closed_to_departure, stop_sell) for every rate plan.
export function fullSyncValues(propertyId: string, nights: Night[]) {
  const perRoom = [...new Map(nights.map((n) => [n.room_type_id + "|" + n.date, n])).values()];   // availability belongs to the room, not the rate plan
  const availability = merge(perRoom, (n) => n.room_type_id, (n) => ({ property_id: propertyId, room_type_id: n.room_type_id, availability: Math.max(0, Math.trunc(Number(n.availability)) || 0) }));
  const restrictions = merge(nights, (n) => n.rate_plan_id, (n) => {
    const minA = Math.max(1, Math.trunc(Number(n.min_stay)) || 1);
    return {
      property_id: propertyId, rate_plan_id: n.rate_plan_id,
      rate: minorToRate(Math.max(1, Math.round(Number(n.rate)))),
      min_stay_arrival: minA,
      min_stay_through: Math.max(1, Math.trunc(Number(n.min_stay_through ?? minA)) || minA),
      max_stay: Math.max(0, Math.trunc(Number(n.max_stay ?? 0)) || 0),
      closed_to_arrival: n.cta === true, closed_to_departure: n.ctd === true, stop_sell: n.stop_sell === true,
    };
  });
  return { availability, restrictions };
}

// Nights (YYYY-MM-DD, property-local) a stay occupies: check-in night up to the night before check-out.
export function stayNights(checkInLocal: string, checkOutLocal: string): string[] {
  if (!DATE.test(checkInLocal) || !DATE.test(checkOutLocal)) return [];
  const out: string[] = [];
  for (let d = checkInLocal; d < checkOutLocal && out.length < 400; d = nextDay(d)) out.push(d);
  return out.length ? out : [checkInLocal];
}

// YYYY-MM-DD from a night date that may arrive as a Date or an ISO timestamp.
export function nightDate(v: unknown): string {
  const s = typeof v === "string" ? v
    : (v instanceof Date && !Number.isNaN(+v) ? v.toISOString() : String(v ?? ""));
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

// Availability delta for the room nights touched by changed bookings ("<room_type_id>|<YYYY-MM-DD>"):
// one call, merged ranges, only those rooms and nights — nothing else is re-sent.
export function availabilityDelta(propertyId: string, nights: Night[], touched: Set<string>) {
  const keys = new Set([...touched].map((k) => k.toLowerCase()));
  const matched = nights.filter((n) => keys.has(`${String(n.room_type_id).toLowerCase()}|${nightDate(n.date)}`));
  return fullSyncValues(propertyId, matched).availability;
}

// Task IDs Channex returns: { data: [{ id, type: "task" }] } (or a single object).
export function taskIds(body: unknown): string[] {
  const d = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(d) ? d : d ? [d] : [];
  return list.map((t) => (t as { id?: unknown })?.id).filter((id): id is string => typeof id === "string");
}

// Channex answers 200 OK even when it rejects a value; the reasons are in meta.warnings / data.warnings.
export function responseWarnings(body: unknown): string[] {
  const b = body as { meta?: { warnings?: unknown }; data?: { warnings?: unknown } } | null;
  const raw = [b?.meta?.warnings, b?.data?.warnings].flatMap((w) => (Array.isArray(w) ? w : []));
  return raw.map((w) => (typeof w === "string" ? w : JSON.stringify((w as { warning?: unknown })?.warning ?? w)).slice(0, 300));
}

// A booking revision from the feed / webhook → the fields NammaStay stores. Channex IDs must be UUID v4;
// the OTA's own reference (unique_id like "BDC-123", ota_reservation_code) is never used as the booking ID.
export function revisionForImport(rev: { id?: unknown; attributes?: Record<string, unknown> }) {
  const a = rev?.attributes || {};
  const revisionId = rev?.id; const bookingId = a.booking_id;
  if (!isUuidV4(revisionId)) throw new Error(`Booking revision ID is not a UUID v4: ${String(revisionId).slice(0, 60)}`);
  if (!isUuidV4(bookingId)) throw new Error(`Channex booking ID is not a UUID v4: ${String(bookingId).slice(0, 60)}`);
  return { ...a, id: bookingId, booking_id: bookingId, revision_id: revisionId };
}

// Retry policy for Channex calls: 429 and 5xx back off (Retry-After wins), everything else fails at once.
export function retryDelayMs(status: number, attempt: number, retryAfter?: string | null): number | null {
  if (status !== 429 && status < 500) return null;
  if (attempt >= 5) return null;
  const ra = Number(retryAfter);
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 30_000);
  return Math.min(1000 * 2 ** attempt, 16_000);
}

// Sliding-window limiter: Channex allows 20 ARI calls per minute per property.
export class AriLimiter {
  private hits = new Map<string, number[]>();
  private limit: number; private windowMs: number; private now: () => number;
  constructor(limit = 20, windowMs = 60_000, now: () => number = () => Date.now()) { this.limit = limit; this.windowMs = windowMs; this.now = now; }
  // Milliseconds to wait before the next call for this property may go (0 = go now). Records the call when 0.
  take(key: string): number {
    const t = this.now(); const list = (this.hits.get(key) || []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.limit) { this.hits.set(key, list); return this.windowMs - (t - list[0]) + 5; }
    list.push(t); this.hits.set(key, list); return 0;
  }
}
