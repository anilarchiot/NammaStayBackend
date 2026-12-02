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
