---
name: add-attractions
description: Bulk-add Attraction documents directly to MongoDB via a one-off script, bypassing the authenticated /api/attractions route. Use when the user asks to add/seed/import a batch of attractions (malls, restaurants, markets, parks, etc.) to the database, especially many at once.
---

# Adding attractions to the DB in bulk

**Before adding any bulk batch of mall/shopping-center tenants**: the user has explicitly asked that
**Books & Stationery** (bookstores, stationery shops — e.g. Waterstones, Steimatzky, Ryman, Moleskine,
Paper Source) and **Telecom & Optical** (phone carriers, opticians, eyewear — e.g. EE, O2, Vodafone,
Specsavers, Vision Express, GrandOptical, Sunglass Hut) stores be excluded from this DB going forward.
If a batch you're about to insert includes any tenant in these two categories, stop and ask the user
specifically whether they want those included this time, rather than adding them by default. This
applies per-batch — always ask, don't silently skip *or* silently include.

This project stores attractions as Mongoose documents (`src/models/Attraction.ts`, collection
`attractions`) in MongoDB. There is no seed file for attractions. For one-off batches (the user
pastes a list of place names), write and run a throwaway `.mjs` script in `scripts/` rather than
hitting the authenticated `POST /api/attractions` route N times — it avoids needing an auth token
and matches the existing precedent (`scripts/migrate-attraction-categories.mjs`).

## Latest standing rules (from the user; these override older defaults below)

- **Hours in doubt: choose one concrete value** (the most-supported schedule from the sources, or the closest official pattern). Never leave `openingHours` empty, and don't use the 24/7 default for unknown hours. Note the chosen value in the chat reply so the user can check it.
- **Prices: record every tier** in the `prices` array (adult, reduced, child, family, group, combined tickets), not just the standard price. `price` is the primary adult/standard amount.
- **No reliable price:** leave `price` empty (`null`), keep the venue, and only verify that it exists.
- **Free admission is valid:** store it with `price: 0` (not `null`) and say it is free in the chat reply. `null` means no reliable price was found.
- **Not a separate attraction:** add it as a child with `parentAttractionId` pointing to the parent record. Never write coordinates on the child.
- **No source found at all:** add only name, city and coordinates.
- **Missing parent:** if a child's parent is not in the DB, add the parent first, then the child.

## Required fields (schema: `src/models/Attraction.ts`)

| Field | Notes |
|---|---|
| `ownerId` | **Required.** ObjectId ref to `User`. Resolve by looking up the user's email in the `users` collection — do not invent an id. |
| `name` | **Required, globally unique** (case-insensitive collation `{locale:"en", strength:2}`). Duplicate insert will fail — check for an existing doc by name first and skip it. |
| `country` | **Required.** Use the country's common English name (e.g. `"Italy"`, `"USA"`). For a US attraction specifically, `country` is `"USA"` and the state goes in the separate `region` field as its ISO 3166-2 code in `US-XX` form (e.g. `"US-NY"` for New York, `"US-CA"` for California) — not the bare state name, and not folded into `country` (that older `country: "US-XX"` convention was migrated away from once the `region` field was added; see `scripts/migrate-attraction-regions.mjs`). |
| `region` | **Optional.** A grouping level between country and city (see `Attraction.region` in `src/types/attraction.ts`) — free text, e.g. `"US-NY"` for a US state, or a recognizable sub-national area like `"Black Forest"` for a cluster of small German towns. Only set it when there's a real reason to (a US state, or a well-known cluster of small towns that would otherwise be lost among dozens of similar-sized cities) — most attractions should leave it unset and group directly under `country` → `city`, unchanged from before this field existed. |
| `city` | **Required** unless `subtype === "flight"`. |
| `types` | Array of ObjectId refs to `AttractionType`, looked up **by name** (e.g. `"Restaurant"`, `"Mall"`, `"Market"`, `"Park"`, `"Zoo"`). Query the `attractiontypes` collection for the exact names you plan to use; if one is missing, stop and report it rather than guessing an id. |
| `durationValue` / `durationUnit` | **Always set both**, even though the schema marks them optional. `src/lib/schedule.ts` (`attractionEndMins`) falls back to `"0"` minutes when missing, which breaks calendar block sizing and conflict detection. Use a realistic estimate per venue type (e.g. malls/parks `"2"`/`"hours"`, quick restaurant meal `"1"`/`"hours"`, sit-down restaurant `"1.5"`/`"hours"`). |
| `coordinates` | `{ lat, lng } \| null`. If asked to add coordinates, use best-effort approximations from general geographic knowledge (no geocoding API is wired into this repo) and say so explicitly in your **chat reply to the user** — don't silently present guesses as verified data, and don't write a disclaimer into the DB record itself (see `notes` row below). |
| `price` / `currency` | `price: number \| null`, `currency` defaults `"USD"` but any code from `src/lib/currencies.ts` is valid (e.g. `"GEL"` for Georgia). **Never guess a number.** Free venues (parks, monuments, most churches) are `price: 0`, not `null`; `null` is for venues with no reliable price found, and for restaurants without a fixed cover price. For anywhere with a real admission fee (museums, gardens, paid attractions), look it up (WebSearch/WebFetch the venue's own site or a source like Tripadvisor/GetYourGuide) and use the real figure — if pricing is tiered (adult/child/student) or variable (pay-per-attraction), set `price` to the adult/base rate and put only the tiers/variability in `notes` (don't restate the base price itself there). Under the latest standing rules, record every tier in the `prices` array (see the pricing sections below), and if no reliable price is found, leave `price` empty and keep the venue. |
| `openingHours` | `Record<"Mon"\|...\|"Sun", {closed: boolean, ranges: {open: "HH:MM", close: "HH:MM"}[]}>` (24h strings — see `NewAttractionModal.tsx`). **`ranges` is an array** so a venue with split hours (e.g. a restaurant open 10:00–12:00 and again 13:00–15:00) can encode both windows for the same day — for the common case of one continuous window, `ranges` still holds a single-item array, e.g. `{closed: false, ranges: [{open: "09:00", close: "18:00"}]}`. A day marked `closed: true` still needs a non-empty `ranges` array (its contents are ignored, but an empty/missing array renders as "hours unknown" rather than the intended "closed" in the UI — always write at least one placeholder range even when closed). **Never fill this with generic "typical hours for the venue type."** Look up each venue's real hours online (WebSearch/WebFetch) before writing this field. If a source gives varying hours per day (e.g. closed Monday, weekend hours differ), encode that per-day rather than flattening to one range. **If, after a real search attempt, no source states the hours, choose one concrete value** — the most-supported schedule from the sources, or the closest official pattern — and never leave `openingHours` empty (see the latest standing rules at the top). Mention in your **chat reply to the user** (not in `notes`) which value you chose and that it is unconfirmed, so they know to double-check before relying on it. If a doc already exists with fabricated/generic hours and you can't verify them, apply the choose-one rule above rather than leaving guessed data in place. If you find a doc whose `openingHours` still uses the old `{closed, open, close}` shape (no `ranges` array) or has a day with `closed: false` but no real open/close values at all, that's stale/corrupted data predating this schema — fix it the same way: real researched ranges if you can find them, else one chosen concrete value (see the choose-one rule above). **When a venue's real hours vary by month/season, that variation belongs entirely in `seasonalHours` (see below), never partly folded into `openingHours`** — don't pick one season (e.g. the off-season, or whichever months are left over) to live in the base `openingHours` field. Even once every month of the year is covered by `seasonalHours` entries, keep the base `openingHours` at the 24/7 default above — **never** an all-`closed: true` placeholder. An all-closed base reads as a real schedule, and it blocks anyone from editing the hours later (the user flagged this on the Polish Aviation Museum record). |
| `websiteUrl` | **Always look up and set the venue's official website** (not a review-aggregator/booking-platform link like Tripadvisor/Google Maps/booking.com) when one exists. This is a normal research step alongside price/hours, not optional flourish — do it for every record in the batch. If a venue genuinely has no official site (a public square, an unbranded viewpoint, a small stall), omit `websiteUrl` rather than substituting a third-party listing page. |
| `photoUrl` | **Always look up and set a real photo**, same tier as `websiteUrl`/price/hours — not optional, and not something to skip "for now." Source: search Wikimedia Commons for the venue (`WebSearch` for `"<venue name> wikimedia commons"` or browse `commons.wikimedia.org` directly) to find one specific real file, then build `https://commons.wikimedia.org/wiki/Special:FilePath/<url-encoded-filename-with-underscores>` — e.g. a file named `Masada from the air.jpg` becomes `.../Special:FilePath/Masada_from_the_air.jpg`. **Verify before writing it to the DB**: `WebFetch` the constructed URL and confirm it redirects to an actual image on `upload.wikimedia.org` — never construct a filename from memory/guesswork and skip verification. If Commons genuinely has no photo of that specific venue, it is acceptable to omit `photoUrl` for that one record, but don't stop looking after a single failed search — try the venue's official website's own og:image or a clearly-labeled press photo as a fallback source before giving up. Do this lookup for every record in a batch up front, the same pass as `websiteUrl`. |
| `subtype` / `residenceType` | **Any place that is accommodation (hotel/guesthouse/apartment/hostel/villa) must be inserted as a Residence, not a plain attraction.** Set `subtype: "residence"` and `residenceType` to one of `"Hotel" \| "Apartment" \| "Hostel" \| "Villa" \| "Other"` (pick the closest fit; use `"Other"` rather than forcing a bad match) — see `AddResidenceModal.tsx` for the reference shape. Also set `price: null` and omit `durationValue`/`durationUnit`/`openingHours` (accommodation doesn't have visiting "hours" or a duration — see `AddResidenceModal.tsx`, which never collects them). Without `subtype: "residence"`, the record is invisible to every trip's Residences section even if it has an accommodation-flavored `types` tag (e.g. `"Hostel"`/`"Apartment"`) — the type tag alone does **not** make it a residence. `checkInDate`/`checkOutDate` are intentionally *not* set here — those are trip-specific booking dates written only when the place is actually added to a trip's schedule, never on the shared library document. |
| `foodStyles` | Array of ObjectId refs to `FoodStyle` (collection `foodstyles`, model `src/models/FoodStyle.ts`) — **only meaningful when the attraction's `types` include a type whose `AttractionType.category` resolves to `"Dining"`** (query `attractiontypes` joined to `attractioncategories` to check; as of this writing that's `Restaurant`, `Bar`, `Café`, `Supermarket`, `Food Truck`, `Ice Cream`). Look up ids **by name** the same way as `types`; if a needed style (e.g. "Italian", "Sushi", "Vegan") doesn't exist yet in `foodstyles`, create it (`{name}`, unique) rather than skipping the field — it's an open admin-managed list, not a fixed enum. Non-dining attractions must omit `foodStyles` entirely (or leave it `[]`) — don't set it on a landmark/museum/park just because it's convenient. |
| `parentAttractionId` | ObjectId ref to another `Attraction` — set when the venue is physically inside another attraction already in the DB (a food-court restaurant inside a Mall, a shop inside a Market, a café inside a Museum), one nesting level enforced by the service layer (a parent can itself be a child, so check the parent's own `parentAttractionId` chain before nesting under it — arbitrary depth is allowed, cycles are not). **When set, do not independently write `coordinates`, `city`, or `country` on the child** — the real app inherits these from the parent at write/read time (see `src/lib/services/nestedAttractions.service.ts`); write the same `city`/`country` string as the parent for consistency in a bulk-insert script anyway (there's no server-side inheritance in a raw `db.collection.insertOne`), but never invent independent coordinates for a nested child. Before batch-inserting into a city, check `db.attractions.find({city, types: <Mall type id>})` for existing malls/markets in that city — if the batch includes a restaurant/store that's actually located inside one of them, nest it rather than inserting it as a flat top-level attraction. |
| `brandId` | ObjectId ref to `Brand` (collection `brands`, model `src/models/Brand.ts`) — set when the venue is a branch of a named chain (Adidas, McDonald's, EDEKA, etc.). **Before researching photo/types for a chain location, check `db.brands.findOne({name: <chain name>})` first** — if the chain already has a Brand doc, just link `brandId` and skip the photo/types lookup entirely (they fall back to the brand's own values at read time, see `formatAttraction`'s brand-fallback logic — this is a live fallback, not a one-time copy, so updating the Brand doc later fixes every linked location at once). If the chain has no Brand doc yet, create one (`{name, photoUrl, websiteUrl, types}` — same research you'd otherwise do per-location, just done once) before inserting the first location, then link every subsequent location in the same batch to it. **Only worth creating a Brand for a real multi-location chain** (3+ branches already in the batch/DB, or clearly about to grow) — a single standalone shop doesn't need one; just set its `photoUrl`/`types`/`websiteUrl` directly as normal. When `brandId` is set, it's still fine (not required) to also set the attraction's own `photoUrl`/`types`/`websiteUrl` directly if a specific location genuinely differs from the chain default (a flagship store with unique architecture, a location with a different official site) — the attraction's own value always wins over the brand's. |
| `notes` | **Free-text, and easy to pollute — keep it empty unless there's a genuine fact to add, with one exception below.** `notes` is for facts about the *venue* that a trip viewer would want to read (e.g. "tour departure times vary by season: ...", "tiered pricing: child 8000 ISK, student 10000 ISK", "hours shown are for the wine-tasting slot only, not general service"). **Describe any attraction that isn't self-explanatory** — museums, landmarks, historic sites, gardens, festivals, and anything whose name alone doesn't say what it is — with a 1–2 line description of what it is and what a visitor sees there (e.g. "Restored Ottoman-era railway station (opened 1892, closed 1998) now housing restaurants, shops and a children's complex."). Keep it to facts from the research, not commentary about the research, and never restate the address, city, price, or hours already on the record. Self-explanatory venues (a named restaurant, a supermarket, a shop chain branch) don't need one. It is never the place for commentary about *your research process* — anything about what you could/couldn't verify, where you looked, or how confident you are is meta-commentary for the **chat reply only**, never the DB. **Hard bans on `notes` content (check every record against this list before inserting, not just the first one in a batch):** (1) a street address, or any restatement of the `city`/`country` already on the record — the schema has no address field and `notes` must not become one; (2) disclaimers about data provenance/confidence — "coordinates are approximate", "checked on <date>", "verified via <source>"; (3) "couldn't verify" / "could not confirm" / "only published on X, not their website" or any other statement about a failed research attempt — if you couldn't verify something, that fact goes in your chat reply, and the DB field itself (e.g. `openingHours`) is simply left unset, with no accompanying note explaining why; (4) restatements of the `price`/`openingHours` values already set on their own fields. If there's nothing left to add once those are stripped out, omit `notes` entirely rather than filling it with boilerplate. |

## Cable cars / funiculars / ropeways (type "Cable Car")

**Always add both the lower and upper station as two separate Attraction documents**, not one record for the whole ride. Give each station its own real name (e.g. `"<Ride Name> (Lower Station)"` / `"<Ride Name> (Upper Station)"` if the ride has no distinct official station names, or the real station names if the source gives them) and its own real, distinct `coordinates`. Every other field — `country`, `city`, `price`, `currency`, `openingHours`, `websiteUrl`, `photoUrl`, `durationValue`/`durationUnit`, `notes` — should be the same on both records, since they describe the same ride/ticket/schedule. This mirrors existing precedent in the DB (e.g. `Rike - Narikala Cable Car (Upper Station)`, `Merkur Mountain Funicular (Summit station)`). Do not nest one station under the other via `parentAttractionId` — they're peers, not parent/child.

## Complex multi-dimensional pricing (spas, water parks, venues with zones/packages)

Some venues (large spas/thermal parks, water parks, multi-zone attractions) publish pricing that
varies along several independent axes at once: package/zone (e.g. "Galaxy" vs "The Palm" vs
"Elysium"), duration/session length (3h / 4.5h / full day), day type (weekday vs weekend),
visitor type (adult/child/senior/student), and named time-of-day specials (morning/afternoon/evening
rates), plus add-on extras (towel rental, zone upgrades) and combo/group passes. Model every one of
these as its own `IPriceTier` row rather than collapsing them — use `product` for the
package/zone/category (e.g. `"Galaxy"`, `"Extras"`, `"Zone Upgrades"`), `label` for the
session/pass name (e.g. `"Weekday (3h)"`, `"Smart pass (2+1) (full day)"`, `"Towel rental"`),
`visitorType` for the demographic or pass-tier (`"Adult"`, `"Child 3-14"`, `"Smart pass 1+1 (3h)"`),
and `days` for applicability (`["weekday"]`, `["weekend"]`, specific weekday names, or `[]` when
day-independent). This produces dozens of tiers for one venue — that's correct, not over-modeling,
when the venue's own official pricing page genuinely has that many rows (see the `Therme Bucharest`
document in the DB, `db.attractions.findOne({name:"Therme Bucharest"})`, as a reference example of
this pattern done right). Only `isPrimary: true` on the single cheapest standard adult walk-in rate;
every other combination is `isPrimary: false`. `product` should be a **broad grouping category** the
venue itself would recognize as one purchase family — e.g. `"Entry"` covering base admission *and*
every combo/multi-day/season pass that gets you into the same core experience, `"Extras"` for optional
add-ons (guided tours, audio guides, photography/filming fees, rentals) — not a restatement of each
row's own `label`; two rows with different `label`s (`"Entry"` vs `"48-Hour Combined Pass"`) can and
often should share the same `product` (`"Entry"`) when they're variations on getting into the same
venue, so a UI grouping by `product` shows a sensible small set of purchase categories rather than
one group per row. This applies to purchase *channel* too, not just combo/pass variants: online vs.
on-site pricing, or a group/school-class rate, are still `product: "Entry"` — put the channel/audience
distinction in `label` (`"online, time-slot"`, `"on-site"`, `"Group Ticket (10+, per person)"`) and
`visitorType`, not in `product` (confirmed via a user correction on `Samurai Museum Berlin`: online
and on-site admission tiers, including the group and school-class rates, all share `product: "Entry"`;
only the guided-tour-add-on and audio-guide rows get `product: "Extras"`). This also holds across
separately-ticketed buildings within one complex: `Schloss Charlottenburg`'s Old Palace and New Wing
are two different buildings needing separate tickets, but both are still just "getting into the
palace" — `product: "Entry"` for both, with the building name in `label` (`"Old Palace"`, `"New Wing"`).
A first attempt at this record split them into `product: "Old Palace"` / `product: "New Wing"`, which
the user corrected back — don't split `product` per building/zone unless the venue's own pricing page
treats them as genuinely distinct purchase products (contrast the Therme Bucharest `"Galaxy"` vs
`"Palm"` case, which really are separately-branded zone passes, not just rooms in the same building).
The one line that *does* get its own product on Charlottenburg is the `Charlottenburg+` day pass — a
combined multi-institution ticket is a different purchase category from single-building entry, so
`product: "Charlottenburg+"` is correct there. A guided tour specifically needs a case-by-case call:
at `Samurai Museum Berlin` "Guided Tour + Ticket" was a separately bookable product on top of a
normal ticket, so it got its own `product: "Extras"`; at `Alpirsbach Monastery`, "Entry + Guided Tour"
is just an alternative *admission tier* — you pick either plain entry or entry-with-tour as your one
ticket type, both get you into the same monastery — so the user corrected a first attempt (which had
split it into `product: "Guided Tour"`) back to `product: "Entry"` for every row, adult/reduced/
family/group/guest-card and with-or-without-tour alike, with the tour distinction living in `label`
(`"Single Entry"` vs `"Entry + Guided Tour"`) and the demographic in `visitorType`. Ask "is this a
separate purchase bolted onto a ticket, or just a different way of buying the same one ticket?" — the
former is its own product, the latter stays `"Entry"`. This threshold turned out narrower than the
Charlottenburg+ case suggested: at `Pont Saint-Bénézet (Pont d'Avignon)` and `Palais des Papes`, even
a two-site combo ticket ("Pont d'Avignon + Palais des Papes & Gardens") stays `product: "Entry"`
alongside the single-site ticket, with the site combination named in `label` instead
(`"Pont d'Avignon"` vs `"Pont d'Avignon + Palais des Papes & Gardens"`) — only the `Avignon City Pass`
(a broader, separately-branded multi-attraction pass, not tied to naming two specific sights) gets its
own product; same logic for ride direction at a cable car/funicular-style attraction: at
`Feldberg Tower (Feldbergturm)`, Uphill-only / Downhill-only / Round-trip / Round-trip+House-of-Nature
are four ways of buying entry to the same tower via the same cable car, not four different products —
a first pass gave each its own `product` (splintering the detail modal into four separate tabs, which
is the bug the user flagged: "why so many price tabs? these are just tiers within the same tab"), the
fix was collapsing all of them to `product: "Entry"` with the ride/combo variant named in `label`
(`"Uphill (incl. Tower)"`, `"Round-trip (incl. Tower + House of Nature)"`, etc.) and `visitorType`
doing the Adult/Child split. The number of tabs a venue ends up with is a direct, checkable signal of
whether `product` was over-split — if a review pass ever turns up a venue with many tabs for what's
conceptually one purchase (one building, one ride, one ticket window), that's the same bug, not
necessarily a sign the venue is genuinely that complex — only a handful of venues (Therme Bucharest's
separately-branded zones, a real multi-institution city pass) legitimately warrant more than one or
two tabs. Only the `Avignon City Pass` (a broader, separately-branded multi-attraction pass) gets its
own `product: "City Pass"`. So: a combo across a couple of named sights that a normal visitor would
tour together is still "Entry"; a distinct pass/product family (city pass, annual pass, parking) is
not. The same no-duplication logic applies one level down,
between `label` and `visitorType` themselves: `label` should carry only the purchase
mechanism/qualifier (a dynamic-pricing band, a channel, "Group (10+, per person)"), and `visitorType`
alone should carry the demographic — don't restate the demographic inside `label` text too. A first
pass at `Spy Museum Berlin` wrote separate labels `"Standard (dynamic pricing, up to)"` and `"Reduced
(dynamic pricing, up to)"` for the adult and reduced rows of the same price band; the user corrected
this to one shared label (`"dynamic pricing, up to"`) with `visitorType: "Adult"` / `"Reduced"` /
`"Child up to 6"` doing all the demographic differentiation, and did the same for group pricing —
`"Group (10+, per person)"` shared by both rows, split only by `visitorType: "Group"` vs `"School
group"` (dropping a separate `"School Class (per person)"` label that repeated the same idea). This
applies even to the plain base-admission case with no dynamic pricing or channel distinction at all:
don't give each demographic its own `label` equal to its own name (`label: "Adult"` / `label: "Child"`
/ `label: "Student"` / `label: "Israeli Senior Citizen"`) — that's the same label/visitorType
duplication bug and it also breaks the detail modal's rendering, which pivots each product's tiers
into a Tier(row) × VisitorType(column) grid keyed by `label` (see
`AttractionDetailModal.utils.ts: buildPricePivot`) — four demographic-named labels render as four
separate single-cell rows instead of one row with four columns. Give the base-rate rows one shared
label describing the purchase type (`"Standard"` is the default when there's no more specific name;
reuse the venue's own term — "Full Price", "General Admission" — if it has one), and put every
demographic split in `visitorType` alone, the same way a `"Group (10+, per person)"` label is shared
across its `visitorType: "Adult"` / `"Child"` rows (confirmed via a user correction on
`Tel Beer Sheva National Park`: `label: "Adult"` / `"Child"` / `"Student"` / `"Israeli Senior Citizen"`
collapsed to a shared `label: "Standard"` across all four, `visitorType` doing the differentiation,
alongside the already-correct shared `"Group (per person)"` label). Set `visitorType: "All"` explicitly on rows that apply to every visitor type (a
flat-rate guided tour, a rental fee) rather than omitting the field — an explicit `"All"` is
self-documenting where an absent field just looks incomplete. Likewise always write `days: []`
(not an omitted key) when a tier isn't day-restricted, for the same reason. Don't invent a `dayType`
field — the schema field is `days` (a string array), not `dayType`; a stray `dayType: null` key is
dead data that doesn't match
`IPriceTier` and won't render. Never insert the same `label`+`visitorType` combination twice in one
`prices` array (see the top-level dedup rule) — if you paste in a maintenance/backfill pass on top of
existing tiers, dedupe against the existing array first.

## Adding a venue's children

When a venue being added is itself a container — a mall, market, museum with distinct in-building
shops/restaurants/exhibits, a castle/palace complex with separately notable sub-sites, a food court,
etc. — research and add its known children (`parentAttractionId` pointing at the new parent) in the
same pass, not just the parent record on its own. Use judgment on depth/breadth: a handful of the
venue's real, individually notable tenants/sub-attractions (shops, restaurants, named galleries,
towers) is the goal, not an exhaustive scrape of every possible unit. If a venue's official site or
research turns up no distinct named children (a plain landmark, a single-room church), it's fine to
add just the parent — don't invent generic children to satisfy this step. Children follow every other
rule in this doc (their own real research for price/hours/website/photo, `parentAttractionId` nesting
rules above, dining ones need `foodStyles`, etc.) — this is an addition to scope, not an exemption
from the per-field requirements.

## Workflow

1. **Explore first** (or reuse knowledge if already established this session): confirm the Mongoose/DB choice, `Attraction`/`AttractionType`/`User` schemas, and read `.env.local` for `MONGODB_URI` (don't print the secret).
2. Resolve the owner (`users` collection, by email) and the needed `AttractionType` ids (`attractiontypes` collection, by name) up front; fail loudly and list available type names if any are missing instead of inserting with a bad/missing type. If the batch includes any dining-category venues (see `foodStyles` row), also resolve/create the `FoodStyle` ids you'll need up front, and check the target city/country for existing Mall/Market attractions to nest food-court-style venues under (see `parentAttractionId` row).
2b. **Research each venue online before writing prices, opening hours, the website link, or the photo** (WebSearch, then WebFetch the venue's own site or a listing site if search snippets are ambiguous). This is required, not optional — do it up front for the whole batch so the insert script only ever writes real values. While you're on the venue's own site for hours/price, grab its URL for `websiteUrl` too, and find/verify a Wikimedia Commons photo for `photoUrl` (see the `photoUrl` row above) — don't make either a separate pass. Coordinates are the one field still allowed to be a best-effort approximation from general knowledge (flagged as such); price, openingHours, websiteUrl, and photoUrl are not.
3. Write a script in `scripts/` (pattern: read `MONGODB_URI` out of `.env.local` with a regex, `mongoose.connect()`, raw `db.collection(...)` operations, `mongoose.disconnect()` at the end — see `scripts/migrate-attraction-categories.mjs`).
4. For each record: check for an existing doc with the same `name` under the unique collation before inserting, so re-runs are idempotent (`[skip]` vs `[created]` logging).
5. Run with `node scripts/<name>.mjs` and report a created/skipped count.
6. If the user asks for a follow-up field (coordinates, price, opening hours) after the initial insert, write a **second small backfill script** that `updateOne`s by `name` (with the same collation) rather than re-running the insert script — the insert script's skip-if-exists logic won't touch already-created docs.
7. Delete or leave the scratch scripts in `scripts/` per user preference — they're throwaway, not meant to be re-run as part of any build/CI step. Don't add them to `package.json` scripts unless asked.

## Gotchas hit in practice

- A record's `name` in the DB can drift from what you originally inserted (e.g. edited later via the UI). If a backfill script reports `[not found]` for a name you're sure you created, search the `attractions` collection with a partial regex match on the distinctive part of the name before assuming the insert failed.
- Don't fabricate precision you don't have — flag approximate coordinates as such in your final chat summary to the user instead of presenting them as verified facts. This disclaimer belongs in the chat reply only, never written into the DB record (`notes` or otherwise) — see the `notes` row above. Price and opening hours must come from an actual web search/fetch, not general knowledge or "typical for this venue type" reasoning — but they diverge on what happens when nothing is found: a genuinely unconfirmed `price` still goes to `null` (see the `price` row above), while unconfirmed `openingHours` takes one chosen concrete value (see the `openingHours` row above) rather than being left unset. Either way, say so by name in the chat reply — don't silently present either as a confirmed fact.
- Some venues (wineries, small local restaurants) only publish hours for a specific bookable experience (e.g. a wine-tasting slot), not general service hours — note that distinction in `notes` rather than presenting the narrower window as the venue's full operating hours.
- Easy to miss: a batch that mixes attractions with hotels/guesthouses/apartments needs the accommodation entries built as Residences (see `subtype`/`residenceType` row above), not as generic attractions with a lodging `types` tag. Tagging an entry `types: ["Apartment"]` *looks* correct and passes schema validation, but silently leaves it out of every trip's Residences UI since that section filters on `subtype === "residence"`. Double-check every accommodation record in a batch has `subtype: "residence"` set before running the insert script.
- It's easy to research price/hours/website for a whole batch and quietly drop `photoUrl` since it doesn't block insertion the way a missing `types` id does — a large batch (dozens of records) can go in with zero photos before anyone notices, since nothing errors. Treat `photoUrl` as equally mandatory to `websiteUrl` in the research pass, and if a checkpoint update to the user reports counts, sanity-check `db.attractions.countDocuments({photoUrl: {$exists: false}})` (or `$in: [null, ""]`) against the batch you just inserted before calling it done.
