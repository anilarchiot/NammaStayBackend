# Channex live test (SHI-22): owner-UI actions that push to Channex

Edge function `channex` — new staff action and changed action. **No SQL needed. No new env vars.**

| Owner does | Website calls | Channex receives |
|---|---|---|
| Save a new booking / edit its dates, bed or room / cancel / no-show / check-out / delete | `channex` `{action:"booking_changed", property_id, booking_id, before}` right after the booking RPC succeeds | ONE `POST /availability` with only the affected room nights (the old nights too, when `before` is sent) |
| `/ota.html` → Two-way channel manager → **Sync now** | `channex` `{action:"sync"}` | exactly 2 calls: `POST /availability` then `POST /restrictions` (500 days). No deletes. Returns `task_ids`. |

`booking_changed` is allowed for the property's owner/manager, or for anyone who can see that booking under RLS (front desk).
The values are always recomputed from `cx_ari`, so a wrong `before` can only re-push true values.
Properties with no enabled `channex_links` row get `{ok:true, skipped}` and nothing is sent.

Tests: `deno test --allow-env --allow-read --allow-net=none supabase/functions/channex/index.test.ts` (17 tests),
`node --test supabase/functions/channex/ari.test.ts` (20 tests).
`e2e/server.ts` runs the real function behind a local fake Supabase + fake Channex so the website can be driven in a headless browser
(see the frontend repo `scripts/channex-owner-sync.e2e.cjs`). Not deployed (deploy-functions.yml only deploys the function folders' index.ts entry points).

## v2 (2 Dec 2026, after the live retest)

The first deploy sent Sync now correctly but create / edit / delete still produced 0 Channex logs and no visible toast.

Cause: `booking_changed` called `cx_ari` for 500 days *before* posting to Channex. The website only waited 8 seconds, then failed silently and navigated away (`location.href` / `location.reload`), which aborts the in-flight function — so Channex never received the POST. Sync now has no 8-second cap, which is why it passed.

Also, if the bed is not in `channex_room_map.bed_ids`, the function returned `{ok:true, availability_updates:0}` with no toast, and any toast the hook did show was immediately replaced by "BK-xxx saved" and then wiped by the navigation.

v2: `cx_ari` is only asked for the days up to the booking (not 500); the website waits 25 seconds; a Channex warning is stashed in sessionStorage and shown on the next page; unmapped beds are reported instead of silent success. If a bed still isn't linked, tap **Update rooms** on `/ota.html` (refreshes `bed_ids`), then save again.
