# MES-Lite

A simple, multi-tenant MES / ERP-lite for small manufacturers: **work orders, inventory and quality records** in one web app. Each company that signs up gets its own isolated workspace.

## Run it

```bash
npm install
JWT_SECRET="$(openssl rand -hex 32)" npm start     # http://localhost:3000
npm test                                           # end-to-end tests on a throwaway DB
```

Requires Node 22.13+ (uses the built-in `node:sqlite`, so no compiler or native build is needed; an "ExperimentalWarning" at startup is normal). Data is stored in `data.db` (SQLite; set `DB_PATH` to change). Set `JWT_SECRET` in production, otherwise sessions reset on every restart.

## What's in v0.1

| Area | Features |
|---|---|
| Items | SKU master (raw / WIP / finished), UoM, reorder points, multi-line BOM |
| Inventory | Append-only stock ledger (receipt / issue / adjust), lots, no negative stock, low-stock alerts |
| Work orders | planned → released → in progress → completed (or cancelled); material availability check; completion **backflushes** BOM components and receipts finished goods in one transaction; scrap tracking; output lot |
| Quality | Incoming / in-process / final inspections (pass/fail, measurements), NCRs with severity and required corrective action to close; failed inspection can auto-open an NCR |
| Lot traceability | Stock is tracked per lot. Completing a work order consumes components **lot by lot, oldest first (FIFO)** and records exactly which lots went in; the finished lot defaults to the work order number if left blank. The Traceability page shows, for any lot, **where it came from** (back through work orders to raw-material receipts, with inspections) and **where it went** (forward through work orders to finished lots, with how much is still on hand or already issued out), and exports a **recall CSV** |
| CSV import / export | **Import** items, bills of materials and opening stock from CSV, with a preview that lists problem rows (spreadsheet row numbers) and an all-or-nothing commit. **Export** items, BOMs, stock by lot, movements, work orders, inspections, NCRs and the audit log (admin) as Excel-friendly CSV. Template files are downloadable on the page |
| Dashboard | Active/overdue WOs, output and scrap rate, inspection pass rate, open NCRs, low stock |
| Multi-tenant | Every row carries `org_id`; every query is scoped to the logged-in user's company |
| Roles | admin, planner, operator, quality (enforced server-side) |
| Audit log | Who did what and when, per work order and company-wide (admin) |

### Using lot traceability

1. **Inventory → Record movement → Receipt**: always enter a lot number for received materials (e.g. the supplier's batch). Stock received without a lot still works, but shows as "no lot recorded" in traces.
2. Run work orders as usual. Materials are taken from the oldest lots automatically, and the finished lot is recorded when you complete the order.
3. **Traceability**: choose an item and lot, or click any lot link (on the Traceability list or on a work order).
4. For a recall: trace the bad raw-material lot, check **Where it went**, and download the recall CSV.

Stock you issue out (**Inventory → Issue**) also takes the oldest lot first, or a specific lot if you type one.

### Using CSV import / export

Open **Import / Export** (planner or admin role to import; anyone can export).

1. Click **Download template** on each card, fill it in Excel or Google Sheets, and save as CSV.
2. Import in this order: **Items**, then **Bills of materials**, then **Opening stock**.
3. Choose the file. It is checked immediately and nothing is saved yet. If any row has a problem, the page lists each one with its row number and the Import button stays disabled. Fix the file and choose it again.
4. Click **Import** to save. A file is applied completely or not at all.

Rules worth knowing:
- **Items** are matched by SKU. New SKUs are created, existing SKUs are updated, and blank cells keep the current value. `type` accepts `raw`, `wip`, `finished` (also "Raw material" / "Finished good"); `active` accepts yes/no or 1/0.
- **BOM** rows for a parent item replace that item's whole BOM. Components and parents must already exist.
- **Opening stock** rows are recorded as receipts (quantity must be positive), so use it for starting balances and give every batch a lot number. Importing the same file twice records the stock twice.
- Up to 5,000 rows per file. Comma- or semicolon-separated, UTF-8, with or without a BOM, are all accepted.
- Exports put a `'` in front of text that starts with `=`, `+`, `-` or `@` so spreadsheets don't treat it as a formula. The items and BOM exports can be imported back as they are.

## Layout

- `server.js`: Express API + SQLite schema (single file)
- `public/`: vanilla-JS single-page frontend, no build step
- `test.js`: end-to-end tests, including cross-tenant isolation and role checks

## Before selling this to real factories

This is a working foundation, not a finished product. Suggested next steps, roughly in priority order:

1. **Production hardening**: Postgres instead of SQLite, HTTPS, password reset by email, a proper rate limiter, scheduled backups.
2. **Billing and onboarding**: Stripe subscriptions, plan limits, invite emails.
3. **Traceability, next level**: pick specific lots manually on a work order (instead of FIFO), serial numbers, customer shipments linked to lots, supplier lot / expiry dates, lot-tracked-only items.
4. **Shop-floor UX**: tablet-friendly operator screen, barcode/QR scanning, photo attachments on inspections.
5. **Quality depth**: inspection plans/checklists per item, tolerances with auto pass/fail, SPC charts, CAPA workflow.
6. **Manufacturing depth**: routings with operations and work centers, scheduling, labor/machine time, multi-level BOM explosion, purchase orders and suppliers.
7. **Integrations**: import for work orders and suppliers, accounting (Tally, QuickBooks, Zoho), REST API keys, webhooks.
8. **Compliance** (if targeting regulated sectors): electronic signatures and immutable records (e.g. ISO 9001 / IATF 16949 / 21 CFR Part 11 style requirements).

## Quality lot disposition

Failed inspections tied to a specific item and lot place that lot on `on_hold`. Held and rejected lots are excluded from material availability and cannot be issued or backflushed. `/api/lots` exposes `quality_status` and `hold_reason` (`pending_inspection` is the default when no disposition record exists).

To release a held lot, a Quality-role user must:
1. Record a passing re-inspection for the same item and lot.
2. Close all NCRs associated with failed inspections for that item and lot, with corrective action.
3. Call `POST /api/lots/:itemId/:lot/release`.

A lot that cannot be saved can be **rejected** instead (Quality page: "Reject & scrap", or `POST /api/lots/:itemId/:lot/reject` with a `reason` and `scrap: true`). Its remaining stock is written off with an audited adjustment and the lot becomes `rejected`.

Held lots are visible on the Dashboard (count and list), and a work order's materials table says how much of a component is on hold. If a work order is blocked only because stock is on hold, the error message says so.

Closing an NCR alone does not release stock. The release and reject actions are audited. Only NCRs created from a failed inspection of that lot block release; a manually opened NCR does not. The new `lot_quality` table is created automatically on startup for existing databases; no destructive database reset is required.

Completed work-order material details now report actual consumed quantity and post-production available stock rather than a misleading shortage calculation. Inspection creation also validates that a selected item matches the selected work order product.

## Additional features & operations

- **Multi-level BOM explosion**: `GET /api/items/:id/bom/explode?qty=...` and the Items / WO UI show nested BOM trees plus gross and net (after WIP stock) raw-material rollups.
- **Suppliers & Purchase Orders**: Manage suppliers and POs (`#/po`), receive goods partially or in full with supplier lot numbers, and link receipts to lot traceability.
- **Customers & Shipments**: Manage customers and outbound shipments (`#/ship`), dispatch lots (FIFO or explicit lot, respecting quality holds), and view shipped customers on lot traces and recall CSVs.
- **Work order editing, partial output & manual lot picking**: Planned or released work orders can be edited (`PUT /api/work-orders/:id`). In-progress work orders support partial production runs (`POST /api/work-orders/:id/produce`) before closing (`POST /api/work-orders/:id/complete`), and optional `lot_picks` to consume specific non-held lots instead of automatic FIFO.
- **Account password & search/pagination**: Users can change their password via `#/account` (`POST /api/auth/change-password`). List endpoints support `q`, `limit`, and `offset` query parameters.
- **SQLite WAL backups**: Run `npm run backup` (`node server.js --backup`) for an atomic `VACUUM INTO` snapshot in `BACKUP_DIR` (default `<db_dir>/backups`, retaining `BACKUP_KEEP=14`). Set `BACKUP_INTERVAL_MIN` for scheduled background backups, and optionally `BACKUP_ADMIN_KEY` (passed via `X-Backup-Key`) to enable `/api/ops/backups`.
- **Production environment**: Set `NODE_ENV=production` and `JWT_SECRET` (startup fails if `JWT_SECRET` is missing in production). Set `TRUST_PROXY` when running behind a reverse proxy.
