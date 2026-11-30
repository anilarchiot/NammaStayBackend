# Channex certification — fixes after the 23 Nov 2026 rejection (branch fix/channex-cert-28nov)

All tests below are run **from the NammaStay app** (Channex screen, Full sync button, a real booking), never by script.
Staging property: Test Property - NammaStay `f3c19b7b-3082-41e4-aae0-1c73140e0b96`. One rate plan per room type
(Andrew, Channex, 27 Nov 2026): the Bed & Breakfast rows are not applicable; leave the second rate plan ID empty on the form.

## What changed

| Test | Fix |
| --- | --- |
| 1 Full sync | "Full sync" button now calls `full_sync`: exactly 2 requests (availability for all rooms, rates & restrictions for all plans), 500 days. Every restriction object carries rate, min_stay_arrival, min_stay_through, max_stay, closed_to_arrival, closed_to_departure, stop_sell. No 2000-value batching, no room clean-up calls mixed in, no booking pull. |
| 2 Single date, single rate | Single night is sent as date_from = date_to; form fields are cleared after "Add to list" and old dates are never restored, so a stray "To" date can't widen the range. "Last night" label + night count preview. |
| 3 Single date, multiple rates | Rows for the same plan and night are merged (later wins); adding the same plan + dates again replaces the earlier row. |
| 4 Multi date, multi rate | One request; consecutive nights with equal values are merged into one date range; exact ranges kept. |
| 5 Min stay | A min stay sets both min_stay_arrival and min_stay_through, as integers. |
| 6 Stop sell | Booleans only ("true"/"yes" converted). |
| 7 Multiple restrictions | One request; max_stay / min stay as numbers (never "4"), CTA/CTD as booleans. |
| 8 Half-year | One request for both plans; if the end date is past Channex's 500-day window it is shortened to the last allowed night and the screen says so (explain on the form). |
| 9 Single date availability | From a booking: cron now sends only the booked room nights (one /availability request) instead of a 500-day full push. The Channex screen still works for a manual value. |
| 10 Multi date availability | Merged date ranges, never one object per night. |
| 11 Booking receiving | Feed + webhook (`?hook=1`): revisions stored by Channex `booking_id` (UUID v4, never `BDC-…`), acknowledged on `/booking_revisions/<revision_id>/ack` only after saving; non-UUID-v4 IDs are refused. |
| 12 Rate limits | 20 ARI requests/min/property limiter; 429 and 5xx retried with back-off (Retry-After honoured). |
| 13 Update logic | Cron no longer full-syncs on a timer: deltas only; one safety full sync a day, off-peak (02:00–05:00 property time). |

Every save shows its Channex task ID in a toast and in the new "Channex task IDs" list on the Channex screen.

## Tests
```
node --experimental-strip-types --test supabase/functions/channex/ari.test.ts      # exact payloads, tests 1–11
deno test --allow-env --allow-read supabase/functions/channex/index.test.ts         # request count per action, faked Channex/Supabase
```

## Rerun steps (after deploy, on the test property)
Use these values exactly (rates are USD on the test property). Do each as **one** save.
1. Full sync: Channex screen → Full sync (2 task IDs). Make the PMS data varied first (weekend/season rules, a few bookings).
2. Rates & restrictions: Twin BAR, 22 Nov 2027, rate 333 → Save.
3. Twin BAR 21 Nov 2027 rate 333; Double BAR 25 Nov 2027 rate 444 → Save (one save, two rows).
4. Twin BAR 1–10 Nov 2027 rate 241; Double BAR 10–16 Nov 2027 rate 312.66 → Save.
5. Twin BAR 23 Nov 2027 min stay 3; Double BAR 25 Nov 2027 min stay 2 → Save.
6. Twin BAR 14 Nov 2027 stop sell Yes; Double BAR 16 Nov 2027 stop sell Yes → Save.
7. Twin BAR 1–10 Nov 2027 CTA Yes, CTD No, max 4, min 1; Double BAR 10–16 Nov 2027 CTA Yes, min 2 → Save.
8. Twin BAR 1 Dec 2027 – 1 May 2028 rate 432, CTA No, CTD No, min 2; Double BAR same dates rate 342, min 3 → Save.
9. Availability: Twin 21 Nov 2027 = 7 and Double 25 Nov 2027 = 0 → Save (or make a booking for those nights in NammaStay).
10. Availability: Twin 10–16 Nov 2027 = 3; Double 17–24 Nov 2027 = 4 → Save.
11. In Channex staging add the "Booking CRS" app → create, modify, cancel a booking. NammaStay pulls (webhook or "Check bookings") and acknowledges; the Channex booking UUID shows in "Bookings from Channex".
Copy the task IDs from the "Channex task IDs" list.
