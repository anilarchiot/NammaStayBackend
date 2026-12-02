// Test-only bridge: runs the REAL `channex` edge function (../index.ts) behind a local HTTP port with Supabase and Channex faked,
// so a headless browser can exercise the owner UI end to end. Nothing here talks to the network.
//   deno run --allow-env --allow-read --allow-net=127.0.0.1 e2e/server.ts   (needs "nodeModulesDir": "auto")
// POST /fn   body = { ctx: { property_id, beds: {double:[bedIds], twin:[bedIds]}, bookings: [...], tz }, body: <the function body> }
// GET  /log  → every Channex request the function made;  POST /reset → clear the log
const PORT = Number(Deno.env.get("E2E_PORT") ?? 4400);
Deno.env.set("SUPABASE_URL", "http://supabase.test"); Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service"); Deno.env.set("SUPABASE_ANON_KEY", "anon");
Deno.env.set("CHANNEX_URL", "http://channex.test"); Deno.env.set("CHANNEX_API_KEY", "fake-key"); Deno.env.set("CRON_SECRET", "cron");

const CXP = "f3c19b7b-3082-41e4-aae0-1c73140e0b96";
const ROOMS: Record<string, { cx: string; plan: string; title: string }> = {
  double: { cx: "79048981-87d3-49d9-b26c-bbc6d31f0276", plan: "0fe8c264-9666-4620-8d0f-4fb7a76c298d", title: "Double Room" },
  twin: { cx: "9da9c2e3-9960-4a5d-a3ab-344b765e939a", plan: "f6627401-e9d7-4142-a006-03b787526875", title: "Twin Room" },
};
let ctx: any = { beds: {}, bookings: [], tz: "Asia/Kolkata", property_id: "" };
let log: { method: string; path: string; body: unknown }[] = []; let task = 0;
const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const ymd = (d: Date) => d.toISOString().slice(0, 10);

function nights() {                                   // what cx_ari would return: real availability from the bookings the browser sent
  const out: unknown[] = []; const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  for (const [key, r] of Object.entries(ROOMS)) {
    const beds: string[] = ctx.beds[key] || [];
    for (let i = 0; i < 120; i++) {
      const day = ymd(new Date(start.getTime() + i * 864e5));
      const busy = beds.filter((b) => ctx.bookings.some((k: any) => k.bed_id === b && ["pending", "confirmed", "checked_in"].includes(k.status) &&
        new Intl.DateTimeFormat("en-CA", { timeZone: ctx.tz }).format(new Date(k.check_in_at)) <= day && day < new Intl.DateTimeFormat("en-CA", { timeZone: ctx.tz }).format(new Date(k.check_out_at)))).length;
      out.push({ room_type_id: r.cx, rate_plan_id: r.plan, date: day, availability: beds.length - busy, rate: 10000 + (i % 7) * 500, min_stay: 1 });
    }
  }
  return out;
}

globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const url = new URL(req.url); const text = req.method === "GET" ? "" : await req.text(); const body = text ? JSON.parse(text) : null;
  if (url.host === "channex.test") {
    const path = url.pathname.replace("/api/v1", "") + url.search; log.push({ method: req.method, path, body });
    if (path.startsWith("/room_types")) return res({ data: Object.values(ROOMS).map((r) => ({ id: r.cx, attributes: { title: r.title } })) });
    if (path.startsWith("/rate_plans")) return res({ data: Object.values(ROOMS).map((r) => ({ id: r.plan, attributes: { title: "Best Available Rate", room_type_id: r.cx } })) });
    if (path.startsWith("/booking_revisions/feed")) return res({ data: [] });
    if (path === "/restrictions" || path === "/availability") return res({ data: [{ id: `00000000-0000-4000-8000-${String(++task).padStart(12, "0")}`, type: "task" }], meta: { message: "Success" } });
    return res({ data: [] });
  }
  const m = url.pathname.match(/\/rest\/v1\/rpc\/(\w+)/);
  if (m) {
    const fake: Record<string, unknown> = { _cx_key: null, cx_status: {}, cx_mark: null, cx_ari: nights(), cx_property_for: ctx.property_id, cx_prune: [], cx_import: {},
      cx_setup_data: { link: { cx_property_id: CXP }, property: { timezone: ctx.tz } } };
    return res(fake[m[1]] ?? null);
  }
  const t = url.pathname.match(/\/rest\/v1\/(\w+)/)?.[1] ?? "";
  const single = (req.headers.get("accept") || "").includes("vnd.pgrst.object");
  const id = url.searchParams.get("id")?.replace("eq.", "");
  const tables: Record<string, unknown> = {
    channex_links: { cx_property_id: CXP, enabled: true, dirty_at: "2026-12-02T00:00:00Z", last_push_at: "2026-12-02T01:00:00Z" },
    properties: { timezone: ctx.tz },
    bookings: ctx.bookings.filter((k: any) => !id || k.id === id).map((k: any) => ({ ...k, property_id: ctx.property_id })),
    channex_room_map: Object.entries(ROOMS).map(([k, r]) => ({ bed_ids: ctx.beds[k] || [], cx_room_type_id: r.cx })),
  };
  let v: any = tables[t] ?? [];
  if (t === "bookings" && single) v = v[0] ?? null;
  return res(single || !Array.isArray(v) ? v : v);
}) as typeof fetch;

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
const realServe = (Deno as any).serve.bind(Deno);
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; return {}; };
await import("../index.ts");

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
realServe({ port: PORT, hostname: "127.0.0.1" }, async (req: Request) => {
  const u = new URL(req.url);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const wrap = (r: Response) => new Response(r.body, { status: r.status, headers: { ...CORS, "content-type": "application/json" } });
  if (u.pathname === "/log") return wrap(res(log));
  if (u.pathname === "/reset") { log = []; return wrap(res({ ok: true })); }
  if (u.pathname === "/fn") {
    const { ctx: c, body } = await req.json(); ctx = c;           // the browser sends its demo bookings/beds along with the call
    const r = await handler(new Request("http://fn.test/channex", { method: "POST", headers: { Authorization: "Bearer user", "content-type": "application/json" }, body: JSON.stringify(body) }));
    return wrap(r);
  }
  return new Response("not found", { status: 404, headers: CORS });
});
console.log("e2e bridge on", PORT);
