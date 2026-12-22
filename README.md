# Merge (Duplicate Check)

Finds duplicate **sets**, **inserts**, **players** (card types) (same insert entered more than once in a set) and duplicate
**parallels** (same parallel entered more than once on a card type) so they can be merged in admin.

## Deploy to Vercel
1. Push this folder to a GitHub repo (or drag it into vercel.com/new).
2. Import in Vercel: Framework preset **Other**. Leave Build Command and Install Command empty —
   `vercel.json` already sets Output Directory `public` and the `/api` functions.
3. Environment Variables (Production + Preview), see `.env.example`:
   - `METABASE_API_KEY` — required (Metabase → Admin → Settings → Authentication → API keys)
   - `SUPER_ADMIN_PIN` — required for super admin
   - `METABASE_HOST`, `SETS_QUESTION_ID`, `INSERTS_QUESTION_ID`, `PLAYERS_QUESTION_ID`, `PARALLELS_QUESTION_ID` — optional, defaults built in
4. Deploy. Open the URL, turn DEMO DATA off, search a Set ID (e.g. `PKMN SWSH 2021`).

## Metabase questions
Paste the latest SQL into each question and make every `{{…}}` a **Text** variable:
- 49567 `sql/sets_duplicates.sql`      → category, set_contains, set_id, year, include_all
- 49568 `sql/inserts_duplicates.sql`   → category, sets, set_contains, set_id, insert_id, insert_contains, include_all
- 49569 `sql/players_duplicates.sql`   → category, sets, set_contains, set_id, insert_id, insert_contains, player_name, include_all
- 49570 `sql/parallels_duplicates.sql` → category, sets, set_contains, set_id, insert_id, insert_contains, player_name, parallel_contains, include_all
If a variable is missing, the app shows which question/variable to fix.

## Not seeing results?
Open `https://<your-app>.vercel.app/api/health`. It shows whether the API key is set and accepted, whether each
question can be read, which variables are missing or not Text, and a test run (set_id = PKMN SWSH 2021) with row count and column names.

## Use
Pick a tab, filter (e.g. Category `Football`, Set contains `absolute`), press SEARCH.
Each group is one duplicated insert/parallel; the variant with the most cards is marked KEEP.
Merge the others into it in admin, then click MARK MERGED (saved in this browser only).

## Default view
On open (live) the app loads every possible duplicate for all four levels — sets, inserts, players, parallels —
with one call per Metabase question (no filters). Each tile shows its group count. ✕ CLEAR SEARCH and ↻ REFRESH reload it.
Very large results are trimmed to stay under Vercel's 4.5 MB response limit (a toast says so; narrow with the search).

## Search (optional)
Pick a tile (SET / INSERT / PLAYER / PARALLEL). The search bar under the tiles changes to that tile:
name, Set ID, Insert ID (not on SET) and Category. Press Return or FIND; ✕ CLEAR SEARCH resets.
Names match word by word ("silver prizm", "lebron james"); case, dots and extra spaces are ignored.
Tick DEMO DATA (or open with ?demo=1) to try the app without Metabase.

## Merging
On any group press FIND MERGE. The left panel is the MAIN (the one you keep; change it with Change main).
The right lists potential duplicates: EXACT matches from the group plus fuzzy look-alikes (60%+ name match)
in the same scope (same sport for sets, same set for inserts/players, same card type for parallels).
MERGE opens Confirm Merge: both records side by side with differences highlighted, a FINAL RESULT preview,
and Merge Right into Left / Merge Left into Right. Confirming adds the merge to the MERGE QUEUE
(saved in this browser). Run each merge in admin, then MARK DONE. EXPORT CSV hands the queue off.

## Super admin
Set SUPER_ADMIN_PIN in Vercel. Click "Super admin" and enter the PIN (demo mode unlocks without a PIN).
Super admins get "+ MANUAL MERGE" in every merge-plan section (pick any two sets / inserts / players / parallels;
the picker loads everything via include_all=yes) and can tick BLOCKED rows after a confirm. Those merges are
marked MANUAL / OVERRIDE in the plan and the queue. Add a Text variable "include_all" to all four Metabase questions.

## Metabase questions (live)
Sets 49567 · Inserts 49568 · Players 49569 · Parallels 49570 on https://arena-club.metabaseapp.com
These are built in as defaults; only METABASE_API_KEY (and SUPER_ADMIN_PIN) must be set in Vercel.


## Run merges in admin (optional, super admin)
The Merge queue has **PREVIEW ADMIN CALLS** and **RUN IN ADMIN** (super admin only, live data only).
Parallels are built in — the same two calls admin makes (Merge, then Confirm):
1. `PATCH https://admin-api.arenaclub.com/parallels/{intoId}` `{"suggestedMergeId":"{fromId}"}`
2. `POST https://admin-api.arenaclub.com/v2/parallels/merge` `{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt","finishedAt"}` → duplicate becomes `archived`.

Players (card types) are built in too — one call, same as admin's Find Merge `?cardType=`:
`POST https://admin-api.arenaclub.com/v2/card-types/merge` `{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt","finishedAt"}` → 200.
Inserts (subsets): `POST https://admin-api.arenaclub.com/v2/subsets/merge`, same body (set `MERGE_INSERTS_URL` to override the path).
Sets: `POST https://admin-api.arenaclub.com/v2/sets/merge`, same body (set `MERGE_SETS_URL` to override the path).
Sets / inserts / players: set `MERGE_<LEVEL>_URL/_METHOD/_BODY` (and `_URL2/_METHOD2/_BODY2` for a confirm step). Placeholders: `{fromId}` `{intoId}` `{startedAt}` `{finishedAt}`.
Admin sign-in is the same as ORDER-BOT / TAG-BOT: link the shared Vercel variables `SUPERTOKENS_CONNECTION_URI` and `SUPERTOKENS_API_KEY` to this project (optional `ADMIN_SESSION_USER_ID`, default Alan Bailey). Other levels need their request set:
- `ADMIN_API_TOKEN` — admin API token (or `ADMIN_API_COOKIE` = the Cookie header from an admin-api request, for a short test; it expires) (sent as `ADMIN_API_AUTH_HEADER: ADMIN_API_AUTH_PREFIX + token`, default `Authorization: Bearer …`)
- `MERGE_SETS_URL`, `MERGE_INSERTS_URL`, `MERGE_PLAYERS_URL`, `MERGE_PARALLELS_URL` — URL template; `{fromId}` = duplicate (goes away), `{intoId}` = main (kept)
- optional `MERGE_<LEVEL>_METHOD` (default POST) and `MERGE_<LEVEL>_BODY` (default `{"fromId":"{fromId}","intoId":"{intoId}"}`)
Get the exact URL/method/body from admin: Find Merge → DevTools Network → click Merge → Copy as cURL.
Runs in order set → inserts → players → parallels and stops at the first failure. Each queue row shows DONE · admin API or FAILED with the reason.

## Neon database (shared merge log)
Set `DATABASE_URL` (Vercel → Storage → connect Neon, or paste the Neon pooled connection string) and redeploy.
Tables are created on first use: `merges` (every queued / run merge), `reviews` (merged / not-a-duplicate marks), `admin_runs` (audit log of every admin write, written by the server).
On open, each browser pulls the shared log and **back-fills** anything it only had locally (demo rows are never stored). The header shows ● NEON when connected.
Without `DATABASE_URL` the app keeps working from browser storage only.

## Notes + player attributes (merge plan)
All four queries return a `NOTE` column (admin's note on the set / insert / card type / parallel, read with OBJECT_CONSTRUCT so a missing column never errors).
Update the Metabase questions with the SQL in `sql/` to get it. Players also show Edition · Rarity · Holo · Shadowless · Full Art;
any difference is highlighted and the match shows CHECK (yellow) instead of EXACT — a warning, not a block.

## Sign-in + users
When `DATABASE_URL` is set, everyone signs in with email + password (Neon `users` table, scrypt-hashed passwords, 30-day signed cookie).
- First run creates the first admin from `ADMIN_EMAIL` / `ADMIN_NAME` (default alan@arenaclub.com, password `Alan123` unless `ADMIN_PASSWORD` is set). Change it from **Password** in the header.
- Admins see **👥 Users**: add people (starting password = first name + 123), switch Member ↔ Admin, turn accounts on/off, reset passwords, remove.
- Admins are super admins automatically (manual merge, overrides, RUN IN ADMIN). Members can browse and queue; writing to admin needs an admin (or the old `SUPER_ADMIN_PIN`).
- Every API (`/api/metabase`, `/api/store`, `/api/admin-merge`, `/api/health`) needs a signed-in user. Each admin write is logged with who ran it (`admin_runs.run_by`).
- Set `SESSION_SECRET` in Vercel (any long random string).

## Admin login troubleshooting (same fixes as ev-bot)
- **403 "invalid claim … arena-admin-tenant":** admin only accepts sessions in its own tenant, `arena-admin`. Merge creates sessions there by default. If `ADMIN_SESSION_TENANT_ID` is set to anything else (e.g. `public`), change it to `arena-admin` or delete it, then redeploy.
- **403 with st-mfa / st-role:** keep `ADMIN_SESSION_MFA_DONE=true`; roles + permissions are added to the session automatically.

## Merge Category (change a set's sport)
The header toggle switches between **MERGE DATA** (duplicate merges, unchanged) and **MERGE CATEGORY**. The app remembers which one you used last, and `?mode=category` opens straight to Category.
MERGE CATEGORY has a **RIFTBOUND** tile, fed by Metabase **50326** (Category Change: sets) and **50328** (Category Change - Cards):
1. Pick the sport. `riftbound` is filled in as a custom value; any of admin's sports can be picked instead.
2. Tick which sets to include, and whether their card types change too.
3. **DRY RUN** lists every set and card type that will change. The first item of each kind is also read from admin with a GET, so a wrong path or login problem shows up before anything is written.
4. **RUN IN ADMIN** (admins only, live data only) writes sets first, then card types, 25 per call. If a set fails, its card types are not touched. RETRY FAILED, DOWNLOAD LOG and ↻ RELOAD FROM METABASE appear afterward.
Every write is logged to Neon `admin_runs` (type `category_set` / `category_card_type`, from_id = record, into_id = new sport, run_by).

Admin sign-in is the same as merges (SuperTokens). The write call defaults are a guess until checked against admin:
`PATCH {ADMIN_API_BASE}/sets/{id}` and `PATCH {ADMIN_API_BASE}/card-types/{id}`, body `{"sport":"{sport}"}`.
If admin uses something else, open DevTools → Network, save a set's sport in admin, copy the request, and set
`CATEGORY_SET_URL` / `CATEGORY_SET_METHOD` / `CATEGORY_SET_BODY` (and `CATEGORY_CARD_*` for card types). Placeholders: `{id}` and `{sport}`.
`riftbound` is not in admin's sport list yet, so admin may reject it with a 400 until engineering adds it.
New tile: add it to `TILES` in `api/admin-category.js` and `CT_TILES` (plus a tile button in `#ctTiles`) in `public/index.html`, with a sets question and a cards question that return the same columns as 50326 / 50328.
Card Types tab: question 50328 now returns `CARD_TYPE_ADMIN_URL`, `LINK_TYPE`, `CARDS_TOTAL`, `AC_NUMBER` (plus task, card and order IDs). The tab shows an Admin "Open ↗" link, the link type, the 8AC number (searchable as 8AC…), and Link / Insert / Sport filters. 50328 only returns card types that have a link, so the 32 card types never used on a card aren't in the tab and won't be changed by a run.
v1.3.3: Merge Category is card types only — the Sets tab and set writes are removed (sets are changed in admin directly). A run changes the card types currently shown (Link / Insert / Sport filters + search), skipping any already on the target sport. Admin column link text is "Click Me".

v1.3.4 — card type write confirmed from admin's own Save (DevTools, Dec 21, card type e7b027d4… Ocean Drake: other → riftbound → other):
`{PATCH|PUT} https://admin-api.arenaclub.com/card_types/{id}` with admin's full edit form —
`cardSetId, edition, isFullArt, isVerified, labelPlayerName, language, note, playerName, rarity, relic, rookie, setNumber, sport, team, total`.
The app reads each card type first (`GET /card_types/{id}`), copies those 15 fields unchanged, sets `sport`, and saves. The response's `sport` is checked; a row only counts as done if it comes back with the new sport. If the read fails, nothing is written for that card type.
Method: PATCH, and PUT if admin refuses PATCH (404/405). Set `CATEGORY_CARD_METHOD` to pin it once confirmed.

v1.3.5 — choose which card types change: tick boxes per row (header box = all shown), SELECT NEXT 1 / 10 / 100 / 200 / ALL SHOWN (top-down from the filtered list, skipping ones already on the target sport), ✕ CLEAR SELECTION, and a CHANGE button on each row to change just that card type right away (with a confirm). DRY RUN / RUN IN ADMIN act on the selection only. Changed rows switch to the new sport on screen and leave the selection, so SELECT NEXT 100 again picks the next batch.

v1.3.6 — Merge Category fills the page width with no left/right scrolling (fixed column widths; text and pills wrap; header row stays at the top while you scroll the page). Clicking a front image opens the FRONT / BACK pop-up (Esc closes). The "Admin call" line now describes the card type save only.

v1.3.7 — Card Types: shift-click a second box to tick/untick every row in between; ticking boxes, SELECT NEXT and CLEAR no longer redraw the table (instant even with 600+ rows); search waits 0.25 s after you stop typing; card images glow green on hover.

v1.3.8 — admin sign-in fix: SuperTokens answered 404 because tenant paths (`/arena-admin/recipe/session`) need CDI 3.0+, and the app sent `cdi-version: 2.21`. Sign-in now tries the configured `SUPERTOKENS_CDI_VERSION`, then 3.0 / 4.0 / 5.0, and keeps the one that works (applies to merges too). If it still fails, the error names the host, path and each version tried. Merge Category has a CHECK ADMIN CONNECTION button (`/api/admin-category?diag=1`): SuperTokens host, tenants the core knows, and a test sign-in — no keys shown.

v1.3.9 — speed:
- Only the tab that's toggled on loads. Opening in MERGE CATEGORY skips the four Merge Data duplicate searches; they load the first time you switch to MERGE DATA.
- Category rows (Metabase 50328) are cached for 5 minutes (server memory + Neon `kv`), so reopening the tab is instant. `CATEGORY_CACHE_SECONDS` changes the time. A live run in admin clears the cache.
- ↻ REFRESH next to RIFTBOUND re-runs 50328 now; the line beside it shows when the rows were loaded, whether they came from the cache, and how long it took.
- Faster 50328 SQL (finds the Riftbound card types first, then only their cards and tasks) — see the chat; same 612 rows.

v1.4.0 — RUN IN ADMIN turns on as soon as card types are selected (shows the count); a dry run first is optional. Each card type is still read from admin before it's saved, and the confirm box shows how many will change.

v1.4.1 — Card Types shows **Card type** (card_type task: ✓ approved / ✓ override = reviewer_override, else queued / done / rejected) and **Review** (review task: ✓ approved, else queued / rejected) as separate columns, with Card type and Review filters. Needs 50328 to return CARD_TYPE_TASK_STATUS, CARD_TYPE_APPROVED, REVIEW_TASK_STATUS, REVIEW_APPROVED (query in chat). Filter bar wraps on narrow screens; link pills shortened (CT + review / CT task).

v1.5.0 — Card Types opens as a card grid (▦ CARDS / ☰ TABLE toggle, remembered): grading company + overall header, "i" admin link, select box, slab front image (click → front/back), name, set · insert · #, card status + sport, Card type / Review approval, Centering / Corners / Edges / Surface / Overall (+ Auto if any), AC and order number with copy, estimated value, tag, Click Me and CHANGE. Shows 120 cards at a time (SHOW MORE / SHOW ALL). Needs 50328 to return the grade columns: GRADING_COMPANY, OVERALL, CENTERING, CORNERS, EDGES, SURFACE, SIGNATURE, CARD_STATUS, ORDER_NUMBER, ESTIMATED_VALUE, TAG, FRONT/BACK_SLAB_PICTURE_URL (query in chat).

v1.5.1 — Table view also uses the slab photos (FRONT/BACK_SLAB_PICTURE_URL) when the card has them; click opens slab front + back. Catalog images only when there's no slab.

v1.5.2 — Table view has a Grades column like TAG-BOT: overall in a box with the grading company (AC / PSA …), then Centering, Corners, Edges, Surface (and Auto when present). Card view already shows the full Centering / Corners / Edges / Surface / Overall boxes.

v1.5.3 — Grader filter (Arena Club, PSA, BGS, SGC, CGC… or Not graded) next to Link / Insert / Sport / Card type / Review; works in card and table views and with SELECT NEXT.

v1.6.0 — Merge Category lists **cards**, one row/tile per card (each with its own grades, slab photos, AC, order, card type + review task status and admin link), instead of one per card type. Selecting cards still changes their **card type's** sport: the app runs each card type once, even when several selected cards share it, and every card on that card type flips to the new sport on screen. Counts read "N cards selected → M card types will change". Needs 50328 = the one-row-per-card query in chat (1,729 cards / 543 card types on Dec 22).

v1.6.1 — ↻ REFRESH shows it working: the button spins and reads REFRESHING…, the cards dim until new rows arrive, then a toast says how many cards loaded and whether they came fresh from Metabase (and how long it took). With Demo Data on, the toast says it reloaded demo data and to turn Demo Data off for live Metabase. Errors show in a toast with the old rows kept.

v1.6.2 — The **i** on each card (ⓘ in the table) opens a TAG-BOT style details pop-up: front and back photos on white, and Grade, Estimated value, Tag, Status, Sport, Order (with Click Me to the card on its order), Card type task, Review task, Subgrades, Overall, Card number, Set ID, AC number (copy), cards on this card type, Card ID and Card type ID. Bottom bar: Click Me (card type page), ‹ Prev / Next › with N of M through the current filtered list, Slab/Card photo, Dark background, Select, CHANGE → sport, Close. Keys: ← → move, S select, B zoom, M slab/card photo, D dark, Esc close.

v1.6.3 — Review page link (admin /grades/review/{review task}?returnUrl=/orders/{order}/cards/{card}) on each card, in the details pop-up (row + button). Automatic review approval waits on the admin save call from that page.

v1.7.0 — review-page steps, from DevTools on Blade Dancer (Dec 22):
1. **Publish to card** = review page "Publish New Data": `PATCH https://admin-api.arenaclub.com/cards/generate_slab_images` with the full card record (sport set). The app reads the card first (`GET /cards/{id}`), sets `sport` to the card type's sport, sends it back, then reads the card again to confirm.
2. **Approve review** = review page "Approve": `POST https://admin-api.arenaclub.com/grades/review` creating an approved `kind:"review"` grade on the card's review task, carrying the card's data. URL and payload are rebuilt from the captured response; confirm against the request Payload tab. Needs Vercel env `CATEGORY_REVIEW_GRADER_ID` (bb79c574-…), `CATEGORY_REVIEW_USER_ID` (2290bf05-…), `CATEGORY_REVIEW_NAME` (Alan Bailey) — approvals are credited to that grader.
RUN IN ADMIN now does, for the selected cards: change each card type once → publish each card → approve each review (tick boxes "publish to card" / "approve review"). A card is skipped if its card type failed. CHANGE on one card / in the i pop-up runs the same steps for that card only. Cards show "card: other" when the card itself hasn't been published yet. 50328 now also returns CARD_SPORT and NEEDS_PUBLISH.

v1.8.0 — five steps, TAG-BOT style ("STEPS 1 … 5 · runs in this order", each with a tick box except 2):
1. **Set sport** — `PATCH /sets/{set id}` with admin's set edit form (brand, endYear, isVerified, labelName, name, note, searchBrand, setId, sport, url, year), read first with `GET /sets/{id}`. Confirmed from DevTools Dec 22 (RB EN 2026).
2. **Card type sport** — `PATCH /card_types/{id}` with the card type edit form (Dec 21).
3. **Approve card type** — `POST /grades/card_type` (kind review, approved, verified flags on, cardSetId from the card type), from the Dec 21 Blade Dancer payload. Off by default.
4. **Publish (slab images)** — `PATCH /cards/generate_slab_images` with the card record (Dec 22).
5. **Approve review** — `POST /grades/review` (Dec 22 response). Off by default.
A card type whose set failed is skipped; card steps are skipped when their card type failed. 50328 also returns SET_SPORT.

v1.8.1 — step 5 confirmed: POST https://admin-api.arenaclub.com/grades/review (DevTools Dec 22). Payload trimmed to admin's fields: status, name, startedAt, finishedAt, duration, graderId, userId, side, cardId, picture ids/urls, overall + subgrades + gradingReport, gradingTaskId, kind:review, plus the card's data (sport etc.).

v1.8.2 — card reads confirmed: GET https://admin-api.arenaclub.com/admin/v1/cards/{id} (DevTools Dec 22). Publish and Approve review now read the card there. Any admin GET that returns 404 retries once with/without the /admin/v1 prefix (covers card type and set reads too).

v1.8.3 — Step 4 now matches admin for Arena Club slabs: PATCH https://admin-api.arenaclub.com/cards/generate_label_images (card record, label/slab image fields blanked) → response label URLs + labelVersion merged into the record → PATCH /cards/generate_slab_images. PSA/other graders skip the label call. Cards already on the sport but missing slab images are no longer skipped. CATEGORY_LABELS=0 turns labels off; CATEGORY_LABEL_URL overrides the address.

v1.8.4 — from the first live run (Calm Rune 8AC004397494): admin sign-in and card type sport worked. generate_slab_images returns OK but doesn't save sport on the card, so Publish now passes on OK and notes that the card's sport is saved by step 5. Approve card type / Approve review now send the NEW sport (they were copying the card's old sport) and step 5 reads the card back to confirm. Approvals default to Alan's grader/user IDs; CATEGORY_REVIEW_* env vars are optional overrides.

v1.8.5 — Approvals (steps 3 and 5) got HTTP 500 from admin's database on Blade Dancer. They now send only fields the card record actually has (they were also sending blank made-up fields like V1 label/slab URLs and endYear). Admin's HTML error pages are now shown as the actual database reason instead of the first 200 characters of SQL.

v1.8.6 — Clean runs with all 5 steps ticked: each step skips work that's already done. Set/card type skip if already on the sport; Approve card type runs only if the card type changes now, the card isn't on the sport yet, or it isn't approved; Publish skips cards already on the sport with a slab image (or published this session); Approve review runs only if the card isn't on the sport yet or isn't approved. Approve review is skipped for a card whose Publish failed. The plan shows 'N already done (skipped)'. Demo mode now uses the same bookkeeping (tested: full run then re-run = nothing to do).

v1.8.7 — Publish keeps the new slab image links admin returns (same as TAG-BOT's grade save).

v1.8.8 — Blade Dancer errors: (1) Approve card type no longer sends label/slab image fields (card_type_grades has no such columns). (2) Approve review reads the full card (/cards/{id}) to fill fields the short /admin/v1 record lacks, e.g. slabKind (NOT NULL on cards); raw cards default to slabKind raw if still missing, pre-graded cards stop with a clear message.

v1.9.0 — Steps 4 and 5 ported from TAG-BOT (arena-tag-mcp lib/admin.ts regenerateImages / approveReview / fullCard), which approves reviews live:
- reads the card with GET /cards/{id} and fills missing fields (slabKind, label names…) from the card's last review grade (GET /grading_tasks?where=card_id=…)
- labels → slab images with the same card; links converted to assets.arenaclub.com, V2 label/slab = label/slab, labelVersion kept; links saved with PATCH /cards/{id} (CATEGORY_SAVE_IMAGE_LINKS=false turns off) and passed to step 5
- Approve review sends TAG-BOT's exact 65 review-page fields (fixed → new links → card → set/subset/parallel/card type aliases → last review grade → null), review task looked up from grading_tasks, grader looked up from /users/{userId}/grader
- Approve card type drops image/slab/label fields (card_type_grades has none)
- after approving, re-reads the card up to 3 times to confirm the sport

v1.9.1 — Approve card type sends only fields that exist as columns in admin's card_type_grades table (73 columns, read from the Snowflake mirror ADMIN.CARD_TYPE_GRADES). Fixes HTTP 500 'column back_picture_url … does not exist'.

v1.9.2 — Card view: status stacked in rows (status · Set · Card · Card type · Review) with a glowing ✓ COMPLETE badge and green outline when finished. Table: new DONE column with a green ✓ (set, card type and card on the new sport, card type override/approved, review approved) and a light green row; CHANGE hidden on finished rows. New filter Done: ✓ complete / not complete.

v1.9.3 — Shows the app version (v1.9.3) in the Riftbound header line so you can tell which version is deployed.

v1.9.4 — Faster runs: approve card type / publish / approve review handle up to 4 cards at the same time inside each batch (CATEGORY_CONCURRENCY, 1–8, default 4), batches of 10 instead of 5. Each card's own steps still run in order (labels → slab → save links; approval after publish). Grader ID is looked up once instead of every batch. The sport check after approving starts after 0.25 s instead of 0.6 s.

v1.9.5 — ALL / ✓ COMPLETE (n) / NOT COMPLETE (n) toggle next to CARDS | TABLE (same as the Done filter).

v1.9.6 — Big runs (100/200+): sets and card types first, then cards go through approve card type → publish → approve review in waves of 10, two waves at a time, so cards finish steadily instead of every card waiting on every publish. Server handles 3 cards at once per batch (CATEGORY_CONCURRENCY), so 6 cards in flight. Busy/timeout errors (429, 502–504, network) retry twice with a 2 s then 6 s pause. ■ STOP button (finishes the current batch, never stops a card halfway). Progress shows cards finished, cards/min and minutes left. Tested: 200 cards / 640 steps with a forced 503 → all ok.

v1.9.7 — Runs go 10 cards at a time through all 5 steps (set → card type → approve card type → publish → approve review), two batches of 10 side by side. A set or card type shared by cards in different batches is changed once by the first batch that needs it; other batches wait for it. Tested: 200 cards, 3 shared sets, 40 shared card types, forced 503 → 643/643 ok, each set and card type changed once.
