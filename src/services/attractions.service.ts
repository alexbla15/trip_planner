import { parseOrThrow } from "./http";

// token is optional (works for anonymous visitors) but must be sent when present —
// otherwise the server can't compute per-city visitedCount/unvisitedCount for the caller.
export async function getCities(
  token?: string | null,
  categories?: string[],
  types?: string[],
  foodStyles?: string[]
): Promise<unknown> {
  const params = new URLSearchParams();
  if (categories && categories.length > 0) params.set("category", categories.join(","));
  if (types && types.length > 0) params.set("type", types.join(","));
  if (foodStyles && foodStyles.length > 0) params.set("foodStyle", foodStyles.join(","));
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await fetch(`/api/attractions/cities${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown>(res);
}

export async function getExploreItems(): Promise<unknown[]> {
  const res = await fetch("/api/explore");
  return parseOrThrow<unknown[]>(res);
}

// includeHidden=true: Explore is a public discovery view over shared place data, not
// trip-planning details — it should never hide an attraction just because the only
// trip referencing it happens to be private (see src/lib/services/attractions.service.ts).
// token is optional (Explore works for anonymous visitors) but must be sent when present —
// otherwise the server treats the caller as anonymous and every result's isVisited comes
// back false regardless of what's actually saved, even for a logged-in user.
// A city can hold more attractions than the server's single-page city cap (100), and the
// Explore city view filters verified/visited/used client-side, so a single page can silently
// drop matches (e.g. Budapest has 135 attractions; a row past the 100th by name never
// reached the client). Paginates through all pages, same approach as getAttractionsByCountry.
export async function getAttractionsByCity(city: string, token?: string | null): Promise<unknown[]> {
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  const fetchPage = async (skip: number) => {
    const res = await fetch(
      `/api/attractions?city=${encodeURIComponent(city)}&includeHidden=true&skip=${skip}`,
      { headers }
    );
    const total = Number(res.headers.get("X-Total-Count") ?? "0");
    const limit = Number(res.headers.get("X-Limit") ?? "0") || 20;
    const page = await parseOrThrow<unknown[]>(res);
    return { page, total, limit };
  };

  const first = await fetchPage(0);
  if (first.page.length === 0 || first.limit >= first.total) return first.page;

  const remainingSkips: number[] = [];
  for (let skip = first.limit; skip < first.total; skip += first.limit) remainingSkips.push(skip);

  const rest = await Promise.all(remainingSkips.map((skip) => fetchPage(skip)));
  return [...first.page, ...rest.flatMap((r) => r.page)];
}

// A bare country-only search is capped at 300 results per page server-side (see
// searchAttractions in src/lib/services/attractions.service.ts). A country-level map view
// needs every attraction, not just the first page, so this paginates through all of them
// using the X-Total-Count/X-Limit headers the route already returns.
//
// `onPage`, when passed, is invoked as soon as EACH page resolves — the first page (fired
// alone, before the total is even known) lets the caller paint immediately instead of
// waiting on every page; any remaining pages (fired in parallel once the total is known)
// stream in afterwards. Without `onPage`, this still resolves once with the full combined
// list, unchanged from before — existing callers (e.g. NearbyAttractionsModal, which only
// ever deals with a small nearby-radius result set) don't need to change.
export async function getAttractionsByCountry(
  country: string,
  token?: string | null,
  onPage?: (page: unknown[]) => void,
): Promise<unknown[]> {
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  const fetchPage = async (skip: number) => {
    const res = await fetch(
      `/api/attractions?country=${encodeURIComponent(country)}&includeHidden=true&skip=${skip}`,
      { headers }
    );
    const total = Number(res.headers.get("X-Total-Count") ?? "0");
    const limit = Number(res.headers.get("X-Limit") ?? "0") || 20;
    const page = await parseOrThrow<unknown[]>(res);
    return { page, total, limit };
  };

  const first = await fetchPage(0);
  onPage?.(first.page);
  if (first.page.length === 0 || first.limit >= first.total) return first.page;

  const remainingSkips: number[] = [];
  for (let skip = first.limit; skip < first.total; skip += first.limit) remainingSkips.push(skip);

  const rest = await Promise.all(
    remainingSkips.map((skip) => fetchPage(skip).then((r) => { onPage?.(r.page); return r; }))
  );
  return [...first.page, ...rest.flatMap((r) => r.page)];
}

/** Max pages of the world-view grid requested at once after the first page. Firing every
 *  remaining page in parallel made each request ~4x slower on the deployed server (≈2s alone,
 *  7–9s when all 16 pages of the 4,532-attraction catalogue ran together). The server now
 *  returns 1,000-row pages for this query (≈5 pages total), so 4 remaining pages fit in one
 *  parallel wave. */
const ALL_ATTRACTIONS_PAGE_CONCURRENCY = 4;

// World-view grid needs every attraction with no country scope at all — same
// pagination approach as getAttractionsByCountry, just without the country param.
// `signal` aborts in-flight page requests (e.g. when the caller re-runs with a new token),
// so a superseded fetch stops competing with the current one for the server.
export async function getAllAttractions(
  token?: string | null,
  onPage?: (page: unknown[]) => void,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  const fetchPage = async (skip: number) => {
    const res = await fetch(`/api/attractions?all=true&includeHidden=true&skip=${skip}`, { headers, signal });
    const total = Number(res.headers.get("X-Total-Count") ?? "0");
    const limit = Number(res.headers.get("X-Limit") ?? "0") || 20;
    const page = await parseOrThrow<unknown[]>(res);
    return { page, total, limit };
  };

  const first = await fetchPage(0);
  onPage?.(first.page);
  if (first.page.length === 0 || first.limit >= first.total) return first.page;

  const remainingSkips: number[] = [];
  for (let skip = first.limit; skip < first.total; skip += first.limit) remainingSkips.push(skip);

  const rest: { page: unknown[] }[] = new Array(remainingSkips.length);
  let next = 0;
  const worker = async () => {
    while (next < remainingSkips.length) {
      const i = next++;
      const r = await fetchPage(remainingSkips[i]);
      onPage?.(r.page);
      rest[i] = r;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(ALL_ATTRACTIONS_PAGE_CONCURRENCY, remainingSkips.length) }, worker)
  );
  return [...first.page, ...rest.flatMap((r) => r.page)];
}

/** All attractions linked to a brand (see `models/Brand.ts`), optionally narrowed to a
 *  country/city — used by BrandModal's "view all locations" list. Capped at the server's
 *  default 300-result page (no pagination needed here; a chain rarely has that many
 *  locations in this DB). */
export async function getAttractionsByBrand(
  brandId: string,
  token?: string | null,
  country?: string,
  city?: string,
): Promise<unknown[]> {
  const params = new URLSearchParams({ brandId, includeHidden: "true" });
  if (country) params.set("country", country);
  if (city) params.set("city", city);
  const res = await fetch(`/api/attractions?${params.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

/** Fetches one attraction by id — used to open a parent attraction's own detail view
 *  from a child's "Part of X" chip, where only the id/name is on hand. */
export async function getAttraction(id: string, token?: string | null): Promise<unknown> {
  const res = await fetch(`/api/attractions/${id}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown>(res);
}

/** Other attractions within `radiusKm` (server caps at 2km) of the given attraction's own
 *  coordinates, closest first — only ever called once the user opens the detail card's
 *  "Nearby" section and clicks to compute it, never on a normal card load. */
export async function getNearbyAttractions(id: string, radiusKm: number, token?: string | null): Promise<unknown[]> {
  const res = await fetch(`/api/attractions/${id}/nearby?radiusKm=${radiusKm}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

/** Direct children of the given attraction (one level of nesting only, see
 *  `nestedAttractions.service.ts`). Used by `AttractionGridCard`'s child-count badge
 *  expansion. */
export async function getChildAttractions(parentAttractionId: string, token?: string | null): Promise<unknown[]> {
  const res = await fetch(`/api/attractions?parentAttractionId=${encodeURIComponent(parentAttractionId)}&includeHidden=true`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

/** Other branches of a chain (e.g. McDonald's, Adidas) in the same city — matched by
 *  name via the existing `q` search param, scoped to `city`. `q` does a partial
 *  case-insensitive regex match server-side, so callers must still filter the result to
 *  an exact (trimmed, case-insensitive) name match themselves. */
export async function getOtherLocationsInCity(name: string, city: string, token?: string | null): Promise<unknown[]> {
  const params = new URLSearchParams({ city, q: name, includeHidden: "true" });
  const res = await fetch(`/api/attractions?${params}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

export async function searchAttractionsByCountry(country: string, query: string, token?: string | null): Promise<unknown[]> {
  const params = new URLSearchParams({ country });
  if (query.trim()) params.set("q", query.trim());
  const res = await fetch(`/api/attractions?${params}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

/** Lists attractions of a given attraction type. Pass `ownerId` to scope to one user's own attractions; omit for all. */
export async function searchAttractionsByType(type: string, ownerId?: string, token?: string | null): Promise<unknown[]> {
  const params = new URLSearchParams({ type });
  if (ownerId) params.set("ownerId", ownerId);
  const res = await fetch(`/api/attractions?${params}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return parseOrThrow<unknown[]>(res);
}

export async function createAttraction(token: string, data: unknown): Promise<unknown> {
  const res = await fetch("/api/attractions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(data),
  });
  const result = await parseOrThrow<unknown>(res);
  notifyAttractionsChanged();
  return result;
}

export async function updateAttraction(id: string, token: string, data: unknown): Promise<unknown> {
  const res = await fetch(`/api/attractions/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(data),
  });
  const result = await parseOrThrow<unknown>(res);
  notifyAttractionsChanged();
  return result;
}

// Broadcasts that an attraction was created/updated, so any listener (e.g. the Navbar's
// admin "backup needed" indicator) can react immediately instead of only picking up the
// change on next mount/reload.
export const ATTRACTIONS_CHANGED_EVENT = "tp:attractions-changed";
function notifyAttractionsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ATTRACTIONS_CHANGED_EVENT));
  }
}

// Deletes the shared Attraction document globally (owner-only, enforced server-side) — not
// to be confused with removeAttractionFromTrip, which only unlinks it from one trip.
export async function deleteAttraction(id: string, token: string): Promise<unknown> {
  const res = await fetch(`/api/attractions/${id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseOrThrow<unknown>(res);
}

export async function getTripAttractions(tripId: string, token?: string | null): Promise<unknown[]> {
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`/api/trips/${tripId}/attractions`, { headers });
  return parseOrThrow<unknown[]>(res);
}

export async function addAttractionToTrip(
  tripId: string,
  token: string,
  payload: unknown,
): Promise<unknown> {
  const res = await fetch(`/api/trips/${tripId}/attractions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseOrThrow<unknown>(res);
}

// Kept as a raw Response: handleFlightUpdate needs to fall back to reading the
// sibling attraction-update response's body when this schedule PATCH fails,
// CalendarSection's putOne throws its own status-coded error, and
// handleCustomSlotUpdate silently no-ops on failure — three different shapes.
export function updateTripAttractionSchedule(
  tripId: string,
  attractionId: string,
  token: string,
  patch: unknown,
): Promise<Response> {
  return fetch(`/api/trips/${tripId}/attractions/${attractionId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
}

// Kept as a raw Response: TripDetailClient checks ok to decide whether to roll
// back optimistic local state, while CalendarSection's custom-slot delete never
// checks status at all (removes locally regardless of server outcome) — throwing
// on failure there would change its behavior.
export function removeAttractionFromTrip(
  tripId: string,
  attractionId: string,
  token: string | null,
): Promise<Response> {
  return fetch(`/api/trips/${tripId}/attractions/${attractionId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token ?? ""}` },
  });
}

export async function markAttractionVisited(attractionId: string, token: string): Promise<unknown> {
  const res = await fetch(`/api/users/me/visited/${attractionId}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseOrThrow<unknown>(res);
}

export async function unmarkAttractionVisited(attractionId: string, token: string): Promise<unknown> {
  const res = await fetch(`/api/users/me/visited/${attractionId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseOrThrow<unknown>(res);
}
