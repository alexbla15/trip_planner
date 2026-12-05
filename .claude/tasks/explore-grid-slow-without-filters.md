# Task: Explore grid cards load slowly with no filters applied

Status: intake

Track: B
Track reason: performance fix in existing Explore grid data loading/rendering; no new visual surface.

## Problem
On the deployed app, the Explore grid view is very slow to show its cards when no filters are
applied. Reported by the user against the deployed version (not localhost).

## Goal
The unfiltered Explore grid shows its first page of attraction cards quickly on the deployed
app, with no regression to filtering, pagination, or the map view.

## Requirements
- Reproduce on the deployed build with no filters set, and measure where time goes
  (network request for the attractions list, server query, client render, image loading).
- Fix the dominant cause. Candidates to check first: an unfiltered query without an index or
  projection, fetching every attraction when only a page is needed, unoptimized card images,
  or per-card work done on every render.
- Keep the existing 100-attraction cap and pagination behaviour intact.

## Constraints
- Diagnose from a real request against the deployed/prod-like data before changing code.
- Display only, unless the measurement shows the slow part is the query itself.

## Out of scope
- Filtered-query performance (user reported the unfiltered case).
- Map view performance.

## Reported details
- Happens on first page load of the unfiltered Explore grid (not pagination or scrolling).
- Takes roughly 13 seconds.
- Happens in every browser, so it is not a client-specific or cache issue.

## Investigation Notes (developer, not yet fixed)
- Deployed measurements (public endpoints, no auth):
  - `GET /api/attractions?all=true&includeHidden=true&skip=0` → 2.35s, 600 KB, `X-Total-Count: 4532`
  - same with `skip=300` → 1.88s, 592 KB
  - `GET /api/attractions/cities` → 1.26s, 73 KB (fired on Explore mount, in parallel)
  - `GET /api/explore?limit=24` → 0.66s (not on the grid path)
- Code path: the world grid is the default view (`viewMode` starts as "grid"). `ExploreClient.tsx`
  effect (~line 300) calls `getAllAttractions` (`src/services/attractions.service.ts` ~line 103),
  which fetches page 1 alone, then fires the remaining 15 pages of 300 in parallel
  (`Promise.all`). Each page runs `searchAttractions` (`src/lib/services/attractions.service.ts`):
  an unfiltered `find` sorted by `{city, name, _id}` (no index matches that sort without a
  `country` prefix), a populate of types/foodStyles/shopStyles, and per-page enrichment queries.
- Grid renders from `worldAttractions` as soon as page 1 arrives (no wait for all pages), so the
  remaining ~2s of page 1 plus the parallel burst is the likely source of the reported ~13s. This is
  NOT yet confirmed: I could not run an explain against the production DB (the probe was blocked),
  and I have no browser timeline.
- Not yet verified: index usage for the unfiltered sort; whether the 15 parallel requests queue on
  the serverless instance/DB pool and slow page 1; whether the cities call contends with page 1.
- Next step needed: a DevTools Network timing of the deployed Explore grid (first
  `/api/attractions?all=true` TTFB and duration, and when cards first paint), or permission to run
  a read-only `explain()` on the `attractions` collection.

## Attempted fixes (developer)
- Read-only `explain()` on production `attractions` (approved by user): a bare unfiltered
  `find` takes ~140 ms and the `{city,name,_id}` sort is a COLLSCAN + in-memory SORT over 4,532
  docs at ~5 ms. The DB query and the missing index are NOT the cause; an index change is not needed.
- Parallel burst measured against deployed: 16 page requests together → 7–9 s each (vs ~2 s alone).
- Tried 1,000-row pages for `all=true`: first page slowed to ~3.5 s and each page took 3–6 s.
  Reverted (commit d62c06b). Deployed page size is back to 300, first page ~2 s.
- Kept in commits 1f89da9 and d62c06b: the world-grid page pool (3 in flight) and cancellation of
  superseded world-grid requests (AbortController on effect cleanup).

## Status
Not verified as fixed. The measured costs do not account for a 13 s wait on their own, so the remaining
time is probably spent in the browser (the cities request, auth hydration, or rendering).
Needed from user: DevTools Network timeline for the deployed Explore page with no filters (time to
first `/api/attractions?all=true` response, and when cards first paint).
