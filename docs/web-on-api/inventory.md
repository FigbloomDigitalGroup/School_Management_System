# Inventory (`admin/inventory`, `teacher/items`)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Pages: `admin/inventory` (`AdminInventory`), `admin/inventory/stock/:section` (the Stock & kitchen pages, no menu entry of their own), `teacher/items` (`TeacherItems`), and `staff/items` (registered in `staff-shell.pages.tsx` with `staffMayReadItems`). Capability flags: `inventoryCapabilities()` and `canReadMyItems()` in `packages/shared/src/capabilities.ts`. The API side is `packages/shared/src/api/inventoryApi.ts` (register and issues) and `packages/shared/src/api/stockApi.ts` (stock in and out and the reports), registered in `apps/web/src/api/pages/inventory.pages.tsx`.

## What works on the API build

- **Admin & Inventory-area holders (`admin/inventory`):** view active register items with out/available counts, add stock or tracked-asset items, issue items to learners, user-linked staff, or a whole class, view open and overdue issues, record returns (`returned`, `damaged`, or `lost`), write off items with nothing out, and export CSV.
- **Edit an item, put a written-off one back, and keep a cost, a purchase date and notes (W1.6; every line below was checked on a real API, except the organisation administrator, which is read from the permission code).** The
  register has an **Edit** button on every row, and the item's window has **Put back on the register** for a written-off item.
  - *What an edit changes* (`PATCH /inventory/items/{itemId}`): name, category, tag, condition, where it is kept, **bought on**, **cost** and **notes**,
    and, for a stock line, its **unit**, its **used up** flag and its **reorder level**. The web reads the item first and sends **only the fields
    that differ** from what the server holds, so the audit event names the fields that really changed (`inventory.item.updated`, field names
    only: never a cost or a note), and a save with nothing changed sends nothing.
  - *What an edit never changes*: **the count and the tracking type.** The API refuses both in a `PATCH`, so the form shows "Copies owned" and
    "Tracked as" read-only, with the reasons ("Changes with Stock-take and Receive: open the item from the register", "Fixed when the item is
    added"). A count moves only with Receive, Use, Waste and Stock-take (stock movements), for a plain stock line as well as a kitchen one. An
    edit with copies out leaves "13 of 15 on the shelf" as it was, and an asset's form has no count and no unit or reorder fields.
  - *The cost* is typed in the school's currency ("150" or "149.50"), kept as **whole cents** (a `bigint` on both databases; the API takes a safe
    integer) and shown with the app's `formatMoney` ("KSh 149.50") in the register's **Unit cost** column. The box reads the text without
    floating-point sums (`parseCostInput`, `costInputFromCents` in `inventory.ts`), refuses a third decimal, a minus sign, text and an amount too
    large to keep, and an untouched box saves the same cents back. A price of 0 is a price (a donated item), blank is none. A priced delivery
    (Receive) still sets the item's price, as on Supabase, and the Receive form is now pre-filled with it.
  - *Notes* are limited to 2,000 characters (the form says so; the API and Supabase say the same). *Bought on* is a date.
  - *Written off.* **Write off** (nothing may be out) and **Put back on the register** (`POST .../unretire`) both work. A written-off item cannot be
    edited until it is put back (the form's save says so if the item was written off meanwhile). Put back changes nothing else: count, cost and
    notes are as they were.
  - *Who*: the same people who can read the register can change it (administrators, holders of the Inventory area, an organisation administrator
    with the delegation). A teacher without the area has no menu entry and `admin/inventory` shows their account page; a parent's **Issued items**
    shows the item's name and tag (so a rename shows) and never a cost, a date or notes.
- **My items (`teacher/items`):** for school administrators and holders of the **Inventory** area (`canReadMyItems`), `fetchMyInventory` loads open issues from `GET /v1/tenants/{tenantId}/inventory/issues` filtered to `holder_user_id === profile.id`.
- **Stock & kitchen (slice S1c).** The same screens as the Supabase build, on the endpoints of `apps/api/docs/INVENTORY-STOCK.md`. The shared functions keep their signatures and Supabase's field names; each has an `onApi()` branch into `stockApi.ts`.
  - **Add a stock line** with a unit, "used up" (consumable) and a reorder level (`POST /inventory/items`). A stock line may start at 0.
  - **Receive, Use, Waste and Stock-take** on an item (`POST /inventory/movements`). A price and supplier go only on a delivery, meals served only on a use, as on Supabase. The item's **history** (`GET /inventory/movements?item_id=`, last 500, with the recorder's name).
  - **The Stock & kitchen tab and its nine pages**: stock value and levels (`/stock-levels`), low stock, flags (`/reports/flags`), spend by month, use per item and its trend, trends and per-head charts (`/reports/usage`, `/reports/headcount`), kitchen cost per meal, clinic, and uniforms. The item names come from `GET /inventory/items`.
  - **A refused movement** shows the server's own sentence: `Only 10 kg of Rice in stock` (409, when another person used the stock after this screen loaded), an item written off (409), a price on a use or a day in the future (400).

## What is hidden and why

| Hidden on the API build | Missing in the API |
|---|---|
| Plain teachers without Inventory area (`teacher/items`) | `GET /v1/tenants/{tenantId}/inventory/issues` requires `resource.inventory.read`, which regular teachers do not hold (finding 13 / `staff-1`) |
| The register does not list written-off items (the Supabase register shows them struck through), so after **Write off** the item's window stays open to put it back, and a written-off item can be opened later only by its `?item=` link | `GET /inventory/items` lists active items only: no `include_retired` (finding inventory-13) |
| Changing an item's count or tracking type in the edit form (read-only there) | The `PATCH` never changes either, by design: a count moves with a stock movement |
| Closed-issue History tab & Lost counter | `GET /inventory/issues` returns open (`status = 'out'`) issues only |
| Hand-out note & charging lost/damaged items to fees | `POST /inventory/issues` accepts no note; fee charge lookup waits on closed-issue history |
| The "AI insights" panel on Stock & kitchen (`stockInsights`) | `stock_insights` is not in the Bloom contract (`bloom-school/1` is chat only, 4,000-character prompts, no structured answer: `INVENTORY-STOCK.md`, "stock_insights") |
| "Billed to families" on the Uniforms page, and uniforms that have come back | Charging fees for an item needs the closed-issue history (above), and the API lists open issues only, so the page counts uniforms still out with people. Its text says so |
| "This term" period, for a person who may not read the term's dates | `GET /academic-terms` needs the Academics area (or teaching a class). `fetchCurrentTermDates` answers `null` for a refusal and the period is left out; a link that asks for it falls back to the year |

Things the screens now say differently on the API build (each is a flag in `inventoryCapabilities()`; on Supabase every one of them is as it was): the Clinic page and the Use form for a Medical item say that sick-bay medicine is **not** taken off stock by itself and must be recorded as use (`sickBayUsesStock`, finding `inventory-6`); a report period is cut to its last 366 days (`reportMaxDays`, finding `inventory-8`); "This term" is offered only when the term's dates were read (`termDatesNeedAcademics`, finding `inventory-4`).

## API notes

- **inventory-1:** As also noted in [the staff shell doc](staff-shell.md) (`staff-1`) and finding 13, `GET /inventory/issues` requires `resource.inventory.read` instead of offering a caller-scoped `GET /me/inventory-issues` endpoint, so teachers and non-Inventory staff cannot see items issued to them yet unless granted the Inventory area.
- **inventory-2: A written-off item has no name in the reports** (see also inventory-13). `GET /inventory/items` lists live items only, and `/reports/usage` rows carry an `item_id` and no name (the flags and stock levels do carry one). A written-off item that had use in the period shows as "Item" in the use tables and is counted under "Other". The API already has `includeRetired` in `listInventoryItems`; exposing it (`?include_retired=true`) or adding `item_name` to the usage rows fixes it.
- **inventory-3: (Resolved by W1.6.)** `PATCH /inventory/items/{itemId}` and `POST .../unretire` exist, and the Edit button, Put back and the cost, date and notes are on (`editItem`, `unretireItem`, `itemCostAndNotes`).
- **inventory-4: "This term" needs the Academics area.** A school administrator, and a teacher who teaches a class, read the terms. A member of staff with only the Inventory area (a storekeeper) gets 403 on `GET /academic-terms`, so the web leaves "This term" out. Adding the current term's dates to `GET /inventory/stock-levels` (or letting `resource.inventory.read` read the current term) would give them the period. The demo teacher could read terms through the teaching role, so the browser check simulated the 403.
- **inventory-5: The Uniforms page counts only what is out.** The list of issues has open issues only, so a returned or lost uniform is not counted, and what was billed cannot be shown. The page says so.
- **inventory-6: Sick-bay medicine is not use.** The API's sick bay does not take medicine from a Medical stock line (`INVENTORY-STOCK.md`, "What differs", 3), so the clinic usage, stock levels and flags read only what was recorded by hand. Supabase counts what the sick bay gave as use.
- **inventory-7: No AI briefing.** See the table above. The panel returns when a structured capability exists in the Bloom contract and a route such as `POST /inventory/insights` reads the flags with the caller's rights.
- **inventory-8: Report periods are limited.** The ledger, usage, spend and cost-per-meal reports answer for at most 400 days, the flags for 366 (headcount 400). The screens' periods are a week, a month, a term or a calendar year, so none is refused, except a term whose dates were never moved on (or one set to run for years): the web cuts every report period to its last 366 days (`capRange`) and the date range above the cards shows what is covered.
- **inventory-9: (Resolved by W1.6.)** `InventoryItem` now carries `unit_cost_cents`, so the Receive form is pre-filled with the item's price, as on Supabase.
- **inventory-10: No `Idempotency-Key` on `POST /movements`** (as on Supabase). A double tap records twice. The screen disables its button while saving, and a mistake is corrected with a Stock-take.
- **inventory-11: The ledger has no screen.** `GET /inventory/reports/ledger` is in the API and no screen asks for it (Supabase's `inventory_ledger` has no caller in the web app either), so nothing was ported for it.
- **inventory-12: "Learners present" is the roll.** The per-head chart's text says "learners present", and the headcount function (Supabase's and the API's) counts learners **on the roll**, not who came. The API's note says the same. Unchanged here: the wording is on both builds.
- **inventory-13: Written-off items cannot be listed.** `GET /inventory/items` takes `limit` and `cursor` only: it answers active items, and an unknown query such as `include_retired=true` is ignored. `listInventoryItems` already has `includeRetired`, but no route passes it. So the register cannot show written-off items (Supabase does, struck through), nobody can find an item to put back unless they still hold its link, and the stock reports cannot name one (inventory-2). The web works around it only for the moment after a write-off (the item's window stays open, and `fetchInventoryItem` reads one item by id, which does return a written-off item). An `include_retired` (or `retired=only`) query on the list would give a written-off view and let Put back be found.
- **inventory-14: A refused `PATCH` always says "at least one item field is required".** The route hands every validation failure the same message, so a cost beyond the safe-integer range, notes over 2,000 characters, a date that is not real and a field the body may not carry (`quantity`, `tracking`) all read like an empty body. The web checks the cost, the notes and the date first, so a person does not meet it, but a client that does not would be told the wrong thing. The message of the failing field (as the `POST` gives) would fix it.
- **inventory-15: Cost and notes have no gate of their own.** `GET /inventory/items` and `GET .../{itemId}` send `unit_cost_cents`, `purchased_on` and `notes` to everyone who may read the register, and `resource.inventory.read` and `.write` come together (the Inventory area, an administrator, a delegation of `area.inventory`), so today nobody can read without being able to change. Checked: a storekeeper (Inventory area only) reads and edits all three; a teacher without the area and a parent get 403 on every item route, and the family item read carries the name, category and tag only. If a read-only role is ever added, the cost and notes need their own gate (or the read should leave them out).
- **inventory-16: An edit has no precondition.** The `PATCH` writes what it is sent (last write wins) and `updated_at` is not checked, so two people editing the same field at once overwrite each other. The web narrows the window by sending only the changed fields, but an `If-Match` on `updated_at` would close it. A count is never in a `PATCH`, so the edit form cannot race a stock movement.
- **inventory-17: The Receive form reads its price with its own sum.** The item form uses the exact parser (`parseCostInput`); the Receive form (`InventoryStock.tsx`) still does `Math.round(Number(text) * 100)`, as on Supabase. It agrees for any price a person types, but it would round a third decimal where the item form refuses it, and it is not exact for amounts near the largest safe integer. Left as it was (a stock-movement screen, not part of W1.6).
