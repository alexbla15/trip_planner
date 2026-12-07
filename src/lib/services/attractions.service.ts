import { Types } from "mongoose";
import { dbConnect } from "@/lib/mongoose";
import { badRequest, notFound, conflict, forbidden } from "@/lib/apiError";
import { isAllDay24h } from "@/lib/openingHours";
import { Attraction, formatAttraction, type IAttraction, type IPriceTier } from "@/models/Attraction";
import { AttractionType } from "@/models/AttractionType";
import { FoodStyle } from "@/models/FoodStyle";
import { ShopStyle } from "@/models/ShopStyle";
import { User } from "@/models/User";
import { Trip, type ITrip, type IScheduleEntry } from "@/models/Trip";
import { getVisitedIdSet, isAttractionVisited } from "@/lib/services/visited.service";
import { getUsedInTripsMap, getUsedInTripNames } from "@/lib/services/usedInTrips.service";
import { getParentNameMap, getParentName, getParentPhotoMap, getParentPhoto, getChildCountMap, getChildCount, resolveParentLink } from "@/lib/services/nestedAttractions.service";
import { getBrandMap, getBrand, resolveBrandLink } from "@/lib/services/brands.service";
import { attractionFieldMatch } from "@/lib/services/attractionTypeFilter.service";
import type { IBrand } from "@/models/Brand";
import type { JwtPayload } from "@/lib/auth";
import type { Attraction as AttractionShape, OpeningHours } from "@/types/attraction";

/** Maps a Mongo E11000 duplicate-key error to the same 409 the pre-check already guards
 *  against, in case of a race between the pre-check and the insert/save. The underlying
 *  unique index is on name+coordinates together (see Attraction model), so a real collision
 *  here always means the same name at the same location. */
function throwIfDuplicateKeyError(err: unknown): never {
  const msg = (err as Error)?.message ?? "";
  if (msg.includes("E11000")) {
    throw conflict("An attraction with this name already exists at this location");
  }
  throw err;
}

/** Validates and normalizes a client-supplied price-tier list: at least one tier, exactly
 *  one flagged primary (the first tier is promoted automatically if the client didn't mark
 *  one — a client bug shouldn't be a 400, since "primary" is a display convenience, not a
 *  business rule the client can violate meaningfully). Returns the normalized tiers plus
 *  the primary tier's amount, which callers sync onto the legacy `price` field so every
 *  existing single-price consumer (cards, budget calculations) keeps working unchanged. */
function normalizePriceTiers(tiers: { product?: string; label: string; amount: number; isPrimary?: boolean; visitorType?: string; days?: string[] }[]): {
  prices: IPriceTier[];
  primaryAmount: number;
} {
  if (tiers.length === 0) throw badRequest("At least one price tier is required");
  const hasPrimary = tiers.some((t) => t.isPrimary);
  const prices: IPriceTier[] = tiers.map((t, i) => ({
    product: t.product?.trim() || undefined,
    label: t.label.trim(),
    amount: t.amount,
    isPrimary: hasPrimary ? !!t.isPrimary : i === 0,
    visitorType: t.visitorType?.trim() || undefined,
    days: t.days?.length ? t.days : undefined,
  }));
  const primary = prices.find((t) => t.isPrimary)!;
  return { prices, primaryAmount: primary.amount };
}

export interface SearchAttractionsParams {
  country?: string | null;
  city?: string | null;
  q?: string | null;
  type?: string | null;
  ownerId?: string | null;
  /** Restricts results to the direct children of this attraction (see
   *  `nestedAttractions.service.ts` — one level of nesting only). Satisfies the "at
   *  least one filter" gate on its own, same as country/city/type. */
  parentAttractionId?: string | null;
  /** Restricts results to attractions linked to this Brand (see `models/Brand.ts`) —
   *  satisfies the "at least one filter" gate on its own, same as country/city/type. Used
   *  by BrandModal's "view all locations" list, optionally narrowed further by `country`/
   *  `city` above (both AND together with this). */
  brandId?: string | null;
  /** Pagination — skip/limit. limit is capped at the per-query-shape default cap below,
   *  so pagination narrows the page size, never exceeds the pre-existing result cap. */
  skip?: number | null;
  limit?: number | null;
  /** Skips the "hidden by private trip" filter below. Attractions are global, shared
   *  place records — not private trip-planning details — so a public discovery view
   *  (Explore's city drill-down) should never hide one just because the only trip
   *  referencing it happens to be private. Defaults to false (the existing filtered
   *  behavior) for every other caller, e.g. trip-scoped attraction search/pickers,
   *  where avoiding a private-trip-only attraction leaking into another user's search
   *  is still the right behavior. */
  includeHidden?: boolean | null;
  /** Explicitly opts into a query with none of country/city/type/parentAttractionId set —
   *  normally rejected below (see the "at least one filter" gate) to stop an accidental
   *  unscoped full-table scan. Explore's world-view grid is the one legitimate caller that
   *  really does want every attraction with no scope at all, paginated the same as the
   *  country-level fetch — `all: true` is how it says so on purpose, not by omission. */
  all?: boolean | null;
}

export interface SearchAttractionsResult {
  items: IAttraction[];
  total: number;
  skip: number;
  limit: number;
}

/** Search attractions with visibility filtering — attractions that only appear on private
 *  trips the caller can't access are hidden from the results. userId is null for
 *  unauthenticated callers. */
export async function searchAttractions(
  userId: string | null,
  params: SearchAttractionsParams
): Promise<SearchAttractionsResult> {
  const { country, city, q, type, ownerId, parentAttractionId, brandId, includeHidden, all } = params;

  if (!all && !country?.trim() && !city?.trim() && !type?.trim() && !parentAttractionId?.trim() && !brandId?.trim()) {
    throw badRequest("country, city, type, parentAttractionId, brandId, or all param is required");
  }

  await dbConnect();

  let hiddenIds: string[] = [];
  if (!includeHidden) {
    const privateFilter = userId
      ? { isPrivate: true, ownerId: { $ne: userId }, "collaborators.userId": { $ne: userId } }
      : { isPrivate: true };

    const accessibleFilter = userId
      ? { $or: [{ ownerId: userId }, { "collaborators.userId": userId }, { isPrivate: { $ne: true } }] }
      : { isPrivate: { $ne: true } };

    const [privateTrips, accessibleTrips] = await Promise.all([
      Trip.find(privateFilter).select("attractionIds").lean(),
      Trip.find(accessibleFilter).select("attractionIds").lean(),
    ]);

    const privateIds = new Set(privateTrips.flatMap((t) => (t.attractionIds ?? []).filter(Boolean).map((id) => id.toString())));
    const accessibleIds = new Set(accessibleTrips.flatMap((t) => (t.attractionIds ?? []).filter(Boolean).map((id) => id.toString())));
    hiddenIds = [...privateIds].filter((id) => !accessibleIds.has(id));
  }

  const filter: Record<string, unknown> = {};
  if (country?.trim()) filter.country = country.trim();
  if (city?.trim()) filter.city = city.trim();
  if (q?.trim()) filter.name = { $regex: q.trim(), $options: "i" };
  if (type?.trim()) {
    const typeDoc = await AttractionType.findOne({ name: type.trim() }).select("_id");
    if (!typeDoc) return { items: [], total: 0, skip: 0, limit: 0 };
    Object.assign(filter, await attractionFieldMatch("types", [typeDoc._id]));
  }
  if (ownerId?.trim()) {
    filter.ownerId = ownerId.trim();
    filter.subtype = { $ne: "flight" };
  }
  if (parentAttractionId?.trim()) filter.parentAttractionId = parentAttractionId.trim();
  if (brandId?.trim()) filter.brandId = brandId.trim();
  if (hiddenIds.length > 0) filter._id = { $nin: hiddenIds };

  // Page size defaults to (and is capped at) the pre-existing per-query-shape limit —
  // pagination narrows the page, it never returns more than the app already allowed.
  // A bare country query with no `q` is Explore's country-view map/grid listing, which
  // wants every attraction in one or two round trips, not a typeahead-sized trickle — a
  // country query WITH `q` is still the search-modal typeahead (AttractionSearchModal),
  // which keeps the low 20 cap on purpose.
  const cap = city?.trim() ? 100 : type?.trim() ? 200 : q?.trim() ? 20 : 300;
  const skip = Math.max(0, params.skip ?? 0);
  const limit = Math.min(Math.max(1, params.limit ?? cap), cap);

  // Ordered by city, then name — groups a country-wide list (e.g. Explore's grid view)
  // by destination instead of interleaving cities alphabetically by attraction name.
  // Final _id tiebreaker: city+name alone isn't guaranteed unique (e.g. a chain with
  // several same-named branches even within one city) — without a tiebreaker, MongoDB
  // doesn't guarantee a stable order among tied documents across separate skip/limit
  // calls, so paginating can return the same document on more than one page while
  // silently skipping another (found via a real 17-branch "Anni's Black Forest Secret"
  // repeating for many consecutive pages in the Explore grid).
  const [items, total] = await Promise.all([
    Attraction.find(filter).populate(["types", "foodStyles", "shopStyles"]).sort({ city: 1, name: 1, _id: 1 }).skip(skip).limit(limit),
    Attraction.countDocuments(filter),
  ]);

  return { items, total, skip, limit };
}

/** Fetches one attraction by id — used for cross-navigation (e.g. opening a parent
 *  attraction's own detail view from a child's "Part of X" chip), where only the id/name
 *  is on hand and the full record is needed. No visibility filtering (unlike
 *  `searchAttractions`) — matches the existing PUT/DELETE handlers' access model,
 *  since this is public discovery data, not a private trip-planning detail. */
export async function getAttractionById(id: string): Promise<IAttraction> {
  await dbConnect();
  const attraction = await Attraction.findById(id).populate(["types", "foodStyles", "shopStyles"]);
  if (!attraction) throw notFound("Attraction not found");
  return attraction;
}

/** Great-circle distance in km between two lat/lng points. */
function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export interface NearbyAttractionResult {
  attraction: IAttraction;
  distanceKm: number;
}

/** Finds other attractions within `radiusKm` of the given attraction's own coordinates —
 *  powers the attraction detail card's on-demand "Nearby" section (never computed until
 *  the user asks, since it's an extra query no caller needs by default). Same visibility
 *  filtering as `searchAttractions` (an attraction only reachable through a private trip
 *  the caller can't access is hidden). Pre-filters with a cheap lat/lng bounding box using
 *  the existing coordinates fields (no geospatial index needed at this dataset size), then
 *  applies the real haversine distance so the box's corner-rounding doesn't leak results
 *  slightly outside the actual circle into the response. */
export async function getNearbyAttractions(
  attractionId: string,
  userId: string | null,
  radiusKm: number
): Promise<NearbyAttractionResult[]> {
  await dbConnect();
  const origin = await Attraction.findById(attractionId).select("coordinates");
  if (!origin) throw notFound("Attraction not found");
  const coords = origin.coordinates;
  if (!coords) return [];

  const privateFilter = userId
    ? { isPrivate: true, ownerId: { $ne: userId }, "collaborators.userId": { $ne: userId } }
    : { isPrivate: true };
  const accessibleFilter = userId
    ? { $or: [{ ownerId: userId }, { "collaborators.userId": userId }, { isPrivate: { $ne: true } }] }
    : { isPrivate: { $ne: true } };
  const [privateTrips, accessibleTrips] = await Promise.all([
    Trip.find(privateFilter).select("attractionIds").lean(),
    Trip.find(accessibleFilter).select("attractionIds").lean(),
  ]);
  const privateIds = new Set(privateTrips.flatMap((t) => (t.attractionIds ?? []).filter(Boolean).map((id) => id.toString())));
  const accessibleIds = new Set(accessibleTrips.flatMap((t) => (t.attractionIds ?? []).filter(Boolean).map((id) => id.toString())));
  const hiddenIds = [...privateIds].filter((id) => !accessibleIds.has(id));

  // A generous bounding box — corners of this box can be up to ~radiusKm*sqrt(2) away, so
  // the exact haversine filter below is still required to trim it down to a real circle.
  const latDelta = radiusKm / 111;
  const lngDelta = radiusKm / (111 * Math.cos((coords.lat * Math.PI) / 180) || 1);

  const filter: Record<string, unknown> = {
    _id: { $ne: attractionId, $nin: hiddenIds },
    "coordinates.lat": { $gte: coords.lat - latDelta, $lte: coords.lat + latDelta },
    "coordinates.lng": { $gte: coords.lng - lngDelta, $lte: coords.lng + lngDelta },
  };

  const candidates = await Attraction.find(filter).populate(["types", "foodStyles", "shopStyles"]).limit(200);

  const results: NearbyAttractionResult[] = [];
  for (const candidate of candidates) {
    if (!candidate.coordinates) continue;
    const distanceKm = haversineKm(coords, candidate.coordinates);
    if (distanceKm <= radiusKm) results.push({ attraction: candidate, distanceKm });
  }
  results.sort((a, b) => a.distanceKm - b.distanceKm);
  return results.slice(0, 50);
}

export interface CreateAttractionInput {
  name?: string;
  country?: string;
  city?: string;
  coordinates?: { lat: number; lng: number } | null;
  /** Nests this attraction inside another (e.g. a restaurant inside a mall) — when set,
   *  `coordinates`/`city`/`country` are inherited from the parent and any client-sent
   *  values for those fields are ignored (silently overridden), not rejected — a child's
   *  location is defined by its parent, not by the caller. */
  parentAttractionId?: string | null;
  /** Links this attraction to a chain/brand (see `models/Brand.ts`) — unlike
   *  parentAttractionId above, this never overrides anything the caller sent; `types` left
   *  empty and `photoUrl`/`websiteUrl` left unset simply fall back to the brand's own
   *  values at read time (see `formatAttraction`), so this field only ever ADDS a default,
   *  never silently discards a client-supplied value. */
  brandId?: string | null;
  types?: string[];
  /** Only meaningful for dining-type attractions — admin-managed food style names. */
  foodStyles?: string[];
  /** Only meaningful for shopping-type attractions — admin-managed shop style names. */
  shopStyles?: string[];
  durationValue?: string;
  durationUnit?: "minutes" | "hours";
  price?: number | null;
  /** Named price tiers — when provided, overrides `price` (the primary tier's amount is
   *  synced onto `price` for backward compat). Omit to create a single-tier attraction
   *  from `price` alone, unchanged from before this field existed. */
  prices?: { label: string; amount: number; isPrimary?: boolean; visitorType?: string; dayType?: "weekday" | "weekend" }[];
  currency?: string;
  openingHours?: OpeningHours;
  openingMonths?: number[];
  seasonalHours?: { title?: string; start: { month: number; day: number }; end: { month: number; day: number }; hours: OpeningHours }[];
  notes?: string;
  photoUrl?: string;
  photoCrop?: { x: number; y: number; w: number; h: number };
  websiteUrl?: string;
  region?: string;
}

// Seasonal hours only layer on top of a 24/7 base — a non-24/7 base alongside seasonal
// ranges stores two competing schedules. Enforced here so no client (or API call) can save one.
function assertSeasonalOnlyOn24h(openingHours: OpeningHours | undefined | null, seasonalHours: unknown) {
  if (!Array.isArray(seasonalHours) || seasonalHours.length === 0) return;
  if (!openingHours || !isAllDay24h(openingHours)) {
    throw badRequest("Seasonal hours can only be used when Opening Hours is 24/7");
  }
}

export async function createAttraction(payload: JwtPayload, body: CreateAttractionInput): Promise<IAttraction> {
  const { name, country, region, city, coordinates, parentAttractionId, brandId, types, foodStyles, shopStyles, durationValue, durationUnit,
    price, prices: priceTiersInput, currency, openingHours, openingMonths, seasonalHours, notes, photoUrl, photoCrop, websiteUrl } = body;
  assertSeasonalOnlyOn24h(openingHours, seasonalHours);

  if (!name?.trim() || (!parentAttractionId && (!country?.trim() || !city?.trim()))) {
    // A child's country/city are inherited from its parent — only required directly when
    // there's no parent to inherit them from.
    throw badRequest("name, country, and city are required");
  }

  await dbConnect();

  const existing = await Attraction.findOne(
    { name: name.trim() },
    undefined,
    { collation: { locale: "en", strength: 2 } }
  );
  if (existing) {
    throw conflict("An attraction with this name already exists");
  }

  const typeIds = types?.length
    ? (await AttractionType.find({ name: { $in: types } }).select("_id")).map((d) => d._id)
    : [];
  const foodStyleIds = foodStyles?.length
    ? (await FoodStyle.find({ name: { $in: foodStyles } }).select("_id")).map((d) => d._id)
    : [];
  const shopStyleIds = shopStyles?.length
    ? (await ShopStyle.find({ name: { $in: shopStyles } }).select("_id")).map((d) => d._id)
    : [];

  // A child's coordinates/city/country are inherited from the parent, not client-supplied —
  // silently overridden rather than rejected, since the location is defined by the parent.
  const parent = parentAttractionId ? await resolveParentLink(parentAttractionId, country) : null;
  const brand = brandId ? await resolveBrandLink(brandId) : null;
  const resolvedCountry = parent?.country ?? country!.trim();
  const resolvedRegion = parent ? parent.region : (region?.trim() || undefined);
  const resolvedCity = parent?.city ?? city!.trim();
  const resolvedCoordinates = parent ? parent.coordinates ?? null : coordinates ?? null;
  const normalizedTiers = priceTiersInput?.length ? normalizePriceTiers(priceTiersInput) : null;

  try {
    const attraction = await Attraction.create({
      ownerId: payload.userId,
      name: name.trim(),
      country: resolvedCountry,
      region: resolvedRegion,
      city: resolvedCity,
      coordinates: resolvedCoordinates,
      parentAttractionId: parent?._id ?? null,
      brandId: brand?._id ?? null,
      // A brand that defines its own types/styles supplies them alone — don't copy them onto the attraction.
      types: brand?.types?.length ? [] : typeIds,
      foodStyles: brand?.foodStyles?.length ? [] : foodStyleIds,
      shopStyles: brand?.shopStyles?.length ? [] : shopStyleIds,
      durationValue: durationValue || undefined,
      durationUnit: durationUnit || undefined,
      price: normalizedTiers ? normalizedTiers.primaryAmount : (price ?? null),
      prices: normalizedTiers?.prices,
      currency: currency || "USD",
      openingHours: openingHours ?? undefined,
      openingMonths: openingMonths?.length ? openingMonths : undefined,
      seasonalHours: seasonalHours?.length ? seasonalHours : undefined,
      notes: notes || undefined,
      photoUrl: photoUrl || undefined,
      photoCrop: photoUrl ? photoCrop : undefined,
      websiteUrl: websiteUrl || undefined,
    });

    await attraction.populate(["types", "foodStyles", "shopStyles"]);
    return attraction;
  } catch (err) {
    throwIfDuplicateKeyError(err);
  }
}

/** Resolves a trip document for mutation — owner or collaborator both qualify. */
async function getAuthedTrip(payload: JwtPayload, tripId: string): Promise<ITrip> {
  await dbConnect();
  const trip = await Trip.findOne({
    _id: tripId,
    $or: [
      { ownerId: payload.userId },
      { "collaborators.userId": payload.userId },
    ],
  });
  if (!trip) throw notFound("Trip not found");
  return trip;
}

export type UpdateAttractionInput = Record<string, unknown>;

/** Update an attraction. Allowed if the requester owns the attraction OR is an owner/collaborator
 *  of a trip that contains it (attractions are shared objects — any trip member who added it
 *  should be able to edit its details, e.g. price). */
export async function updateAttraction(
  payload: JwtPayload,
  id: string,
  body: UpdateAttractionInput
): Promise<IAttraction> {
  await dbConnect();

  const attraction = await Attraction.findById(id);
  if (!attraction) {
    throw notFound("Attraction not found");
  }
  assertSeasonalOnlyOn24h(
    body.openingHours !== undefined ? (body.openingHours as OpeningHours) : attraction.openingHours,
    body.seasonalHours !== undefined ? body.seasonalHours : attraction.seasonalHours
  );

  const isAttractionOwner = attraction.ownerId.toString() === payload.userId;
  if (!isAttractionOwner) {
    const hasTripAccess = await Trip.exists({
      attractionIds: id,
      $or: [{ ownerId: payload.userId }, { "collaborators.userId": payload.userId }],
    });
    if (!hasTripAccess) {
      throw notFound("Attraction not found");
    }
  }

  if (body.name && (body.name as string).trim().toLowerCase() !== attraction.name.toLowerCase()) {
    // A name match only conflicts when the coordinates match too — real-world places can
    // share a name at different locations (e.g. two "Central Park"s). Without coordinates
    // on either side, we can't confirm it's actually the same place, so no conflict.
    const nextCoordinates = body.coordinates !== undefined
      ? (body.coordinates as { lat: number; lng: number } | null)
      : attraction.coordinates ?? null;

    if (nextCoordinates?.lat != null && nextCoordinates?.lng != null) {
      const duplicate = await Attraction.findOne(
        {
          name: (body.name as string).trim(),
          _id: { $ne: attraction._id },
          "coordinates.lat": nextCoordinates.lat,
          "coordinates.lng": nextCoordinates.lng,
        },
        undefined,
        { collation: { locale: "en", strength: 2 } }
      );
      if (duplicate) {
        throw conflict("An attraction with this name already exists at this location");
      }
    }
  }

  // Nesting: setting a parent inherits its coordinates/city/country (overriding any
  // country/city/coordinates also present in this same request — a child's location is
  // defined by its parent, not independently). `null` explicitly clears the link; the
  // last-inherited coordinates/city/country are left in place (the place didn't physically
  // move just because its "part of X" link was removed) — `undefined` (key absent) leaves
  // the existing link untouched entirely.
  let parentJustSet: IAttraction | null = null;
  if (body.parentAttractionId !== undefined) {
    if (body.parentAttractionId === null) {
      attraction.parentAttractionId = null;
    } else {
      parentJustSet = await resolveParentLink(body.parentAttractionId as string, body.country as string | undefined, id);
      attraction.parentAttractionId = parentJustSet._id as IAttraction["parentAttractionId"];
      attraction.country = parentJustSet.country;
      attraction.region = parentJustSet.region;
      attraction.city = parentJustSet.city;
      attraction.coordinates = parentJustSet.coordinates ?? null;
    }
  }

  // Captured before the brand-link block below updates attraction.brandId — distinguishes
  // "types changing because this request is the one linking the brand" (allowed; the
  // client applies the brand's own default types as part of that action) from "types
  // changing on an attraction that was ALREADY brand-linked" (not allowed — see the
  // `types` block further down).
  const wasAlreadyBrandLinked = !!attraction.brandId;

  // Brand link: `null` explicitly clears it, `undefined` (key absent) leaves it untouched.
  // Unlike the parent link above, this never writes onto any other field — it's a pure
  // fallback-only default, so there's nothing to "re-apply" when it's cleared.
  // The brand this request links, if any. A brand that defines its own types/styles supplies
  // them alone, so those values are never stored on the attraction (see the blocks below).
  let linkedBrand: IBrand | null = null;
  if (body.brandId !== undefined) {
    if (body.brandId === null) {
      attraction.brandId = null;
    } else {
      linkedBrand = await resolveBrandLink(body.brandId as string);
      attraction.brandId = linkedBrand._id as IAttraction["brandId"];
    }
  }

  // Core fields — country/region/city/coordinates only apply here when a parent wasn't
  // just set above (which already resolved and applied them from the parent).
  if (body.name) attraction.name = body.name as string;
  if (!parentJustSet) {
    if (body.country) attraction.country = body.country as string;
    if (body.region !== undefined) attraction.region = (body.region as string)?.trim() || undefined;
    if (body.city) attraction.city = body.city as string;
    if (body.coordinates !== undefined) attraction.coordinates = body.coordinates as { lat: number; lng: number } | null;
  }
  // Types are the brand's own default once linked — not independently editable on top of
  // that (see AttractionTypePicker's `disabled` prop in NewAttractionModal, which already
  // blocks this client-side; this is the server-side backstop). Skipped only when the
  // attraction was ALREADY brand-linked before this request — the request that does the
  // initial linking still applies the brand's own default types normally.
  if (body.types && !wasAlreadyBrandLinked && !linkedBrand?.types?.length) {
    const names = body.types as string[];
    const typeDocs = await AttractionType.find({ name: { $in: names } }).select("_id");
    attraction.types = typeDocs.map((d) => d._id) as unknown as IAttraction["types"];
  }
  // Same brand-lock rule as types above — food/shop styles are the brand's own default
  // once linked, not independently editable on top of that.
  if (body.foodStyles !== undefined && !wasAlreadyBrandLinked && !linkedBrand?.foodStyles?.length) {
    const names = body.foodStyles as string[];
    const foodStyleDocs = names.length
      ? await FoodStyle.find({ name: { $in: names } }).select("_id")
      : [];
    attraction.foodStyles = foodStyleDocs.map((d) => d._id) as unknown as IAttraction["foodStyles"];
  }
  if (body.shopStyles !== undefined && !wasAlreadyBrandLinked && !linkedBrand?.shopStyles?.length) {
    const names = body.shopStyles as string[];
    const shopStyleDocs = names.length
      ? await ShopStyle.find({ name: { $in: names } }).select("_id")
      : [];
    attraction.shopStyles = shopStyleDocs.map((d) => d._id) as unknown as IAttraction["shopStyles"];
  }
  if (body.durationValue !== undefined) attraction.durationValue = body.durationValue as string;
  if (body.durationUnit !== undefined) attraction.durationUnit = body.durationUnit as "minutes" | "hours";
  if (body.prices !== undefined) {
    const tiers = body.prices as { label: string; amount: number; isPrimary?: boolean; visitorType?: string; dayType?: "weekday" | "weekend" }[];
    if (tiers.length === 0) {
      attraction.prices = undefined;
      if (body.price === undefined) throw badRequest("At least one price tier is required, or send `price` to fall back to a single rate");
    } else {
      const normalized = normalizePriceTiers(tiers);
      attraction.prices = normalized.prices;
      attraction.price = normalized.primaryAmount;
    }
  }
  // Only applied when `prices` wasn't also sent in this same request — `prices` (above)
  // already resolves and syncs the correct `price` from the new primary tier.
  if (body.price !== undefined && body.prices === undefined) attraction.price = body.price as number | null;
  if (body.currency !== undefined) attraction.currency = body.currency as string;
  if (body.openingHours !== undefined) {
    attraction.openingHours = body.openingHours as OpeningHours;
  }
  if (body.openingMonths !== undefined) {
    attraction.openingMonths = body.openingMonths as number[];
  }
  if (body.seasonalHours !== undefined) {
    attraction.seasonalHours = body.seasonalHours as IAttraction["seasonalHours"];
  }
  if (body.notes !== undefined) attraction.notes = body.notes as string;
  if (body.photoUrl !== undefined) attraction.photoUrl = body.photoUrl as string;
  // null (not undefined — this form always submits the complete object, so undefined
  // would be dropped by JSON.stringify and never reach this `!== undefined` check at
  // all, silently leaving a previous value in place; see the seasonalHours fix for the
  // same pitfall) explicitly resets to the default center crop.
  if (body.photoCrop !== undefined) {
    attraction.photoCrop = (body.photoCrop ?? undefined) as IAttraction["photoCrop"];
  }
  if (body.websiteUrl !== undefined) attraction.websiteUrl = body.websiteUrl as string;
  // Admin-only field — checked on demand rather than up front, so the common (non-admin,
  // no `verified` in body) edit path never pays for the extra User lookup.
  if (body.verified !== undefined) {
    const caller = await User.findById(payload.userId).select("role");
    if (caller?.role !== "admin") {
      throw forbidden("Only admins can update the verified flag");
    }
    attraction.verified = body.verified as boolean;
  }

  // NOTE: plannedDate, plannedTime, actualDuration* are now trip-specific schedule fields
  // and live in Trip.schedules — they are NOT updated here.
  // Use PATCH /api/trips/:id/attractions/:attractionId for scheduling.

  // Subtype fields
  if (body.subtype !== undefined) attraction.subtype = body.subtype as "residence" | "flight";
  if (body.residenceType !== undefined) attraction.residenceType = body.residenceType as string;
  if (body.checkInDate !== undefined) attraction.checkInDate = body.checkInDate as string;
  if (body.checkOutDate !== undefined) attraction.checkOutDate = body.checkOutDate as string;
  if (body.flightNumber !== undefined) attraction.flightNumber = body.flightNumber as string;
  if (body.airline !== undefined) attraction.airline = body.airline as string;
  if (body.departureAirport !== undefined) attraction.departureAirport = body.departureAirport as string;
  if (body.arrivalAirport !== undefined) attraction.arrivalAirport = body.arrivalAirport as string;
  if (body.departureTime !== undefined) attraction.departureTime = body.departureTime as string;
  if (body.arrivalTime !== undefined) attraction.arrivalTime = body.arrivalTime as string;
  if (body.gate !== undefined) attraction.gate = body.gate as string;
  if (body.seat !== undefined) attraction.seat = body.seat as string;

  try {
    await attraction.save();
  } catch (err) {
    throwIfDuplicateKeyError(err);
  }

  await attraction.populate(["types", "foodStyles", "shopStyles"]);
  return attraction;
}

/** Hard-delete the global attraction document. Owner-only. To unlink from a single trip
 *  without deleting, use removeAttractionFromTrip instead. */
export async function deleteAttraction(payload: JwtPayload, id: string): Promise<void> {
  await dbConnect();

  const attraction = await Attraction.findOne({ _id: id, ownerId: payload.userId });
  if (!attraction) {
    throw notFound("Attraction not found");
  }

  // Block rather than silently orphan children's parentAttractionId — matches how
  // destructive actions are generally guarded elsewhere in this app.
  const childCount = await getChildCount(id);
  if (childCount > 0) {
    throw conflict(`Cannot delete — ${childCount} attraction${childCount === 1 ? "" : "s"} still nested inside this one. Remove or reassign them first.`);
  }

  await attraction.deleteOne();
}

// ── Day alternatives — effective-schedule resolution ──────────────────────────────────
//
// Trip.schedules is the main schedule; Trip.dayAlternatives holds every alternate plan
// ever created for a day (keyed `${day}::${id}`), and Trip.activeDayAlternative says
// which one (if any) is currently "live" for each day. Every reader of a trip's
// attractions — the calendar, the map, the Costs tab, schedule alerts — goes through
// listTripAttractions, so resolving the live version HERE, once, is what makes switching
// a day's active alternative transparently affect all of them with no extra wiring.

function dayAltKey(day: string, altId: string): string {
  return `${day}::${altId}`;
}

/** The schedule entries that are actually "live" right now: every main-schedule entry
 *  whose day has no active alternative, plus every entry from each day's active
 *  alternative (if any). A day with zero scheduled items and no alternative contributes
 *  nothing, same as today. */
function getEffectiveScheduleEntries(trip: ITrip): Array<[string, IScheduleEntry]> {
  const active = trip.activeDayAlternative;
  if (!active || active.size === 0) {
    return [...(trip.schedules?.entries() ?? [])];
  }

  const result: Array<[string, IScheduleEntry]> = [];
  for (const [key, entry] of trip.schedules?.entries() ?? []) {
    const day = entry?.plannedDate;
    if (day && active.has(day)) continue; // superseded by that day's active alternative
    result.push([key, entry]);
  }
  for (const [day, altId] of active.entries()) {
    if (!altId) continue;
    const alt = trip.dayAlternatives?.get(dayAltKey(day, altId));
    if (!alt) continue;
    for (const [key, entry] of alt.schedules?.entries() ?? []) {
      result.push([key, entry]);
    }
  }
  return result;
}

/** Raw (flattenMaps'd) counterpart of getEffectiveScheduleEntries, for the custom-slot/
 *  flight extraction below, which reads schedule fields (isCustomSlot, name, …) that
 *  aren't declared on the cached Mongoose sub-schema and so need the bypass-strict-mode
 *  raw object rather than the hydrated document. */
function getEffectiveRawSchedules(
  rawTrip: { schedules?: Record<string, unknown>; dayAlternatives?: Record<string, { schedules?: Record<string, unknown> }>; activeDayAlternative?: Record<string, string> }
): Record<string, unknown> {
  const active = rawTrip.activeDayAlternative ?? {};
  const activeDays = Object.keys(active).filter((d) => active[d]);
  if (activeDays.length === 0) return rawTrip.schedules ?? {};

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawTrip.schedules ?? {})) {
    const day = (entry as { plannedDate?: string } | null)?.plannedDate;
    if (day && active[day]) continue;
    result[key] = entry;
  }
  for (const day of activeDays) {
    const altId = active[day];
    const alt = rawTrip.dayAlternatives?.[dayAltKey(day, altId)];
    for (const [key, entry] of Object.entries(alt?.schedules ?? {})) {
      result[key] = entry;
    }
  }
  return result;
}

/** Reads an entry wherever it currently lives — an active alternative's schedule map, if
 *  that's where it was created, otherwise the main schedule. Read-only counterpart of
 *  locateScheduleEntry, for call sites that don't need to know the write path. */
function getScheduleEntry(trip: ITrip, key: string): IScheduleEntry | null {
  for (const [day, altId] of trip.activeDayAlternative?.entries() ?? []) {
    if (!altId) continue;
    const alt = trip.dayAlternatives?.get(dayAltKey(day, altId));
    if (alt?.schedules?.has(key)) return alt.schedules.get(key) ?? null;
  }
  return trip.schedules?.get(key) ?? null;
}

interface ScheduleWriteTarget {
  pathPrefix: string;
  /** Set only when the target is a day-alternative's own schedule map, not the main one. */
  variant: { day: string; altId: string } | null;
}

/** Finds which schedule map an existing entry currently lives in — the active
 *  alternative for its day, if that's where it was created/moved to, otherwise the main
 *  schedule. Used by update/remove so edits land wherever the entry actually is, without
 *  the caller needing to know about alternatives at all. */
function locateScheduleEntry(trip: ITrip, key: string): ScheduleWriteTarget {
  for (const [day, altId] of trip.activeDayAlternative?.entries() ?? []) {
    if (!altId) continue;
    const alt = trip.dayAlternatives?.get(dayAltKey(day, altId));
    if (alt?.schedules?.has(key)) {
      return { pathPrefix: `dayAlternatives.${dayAltKey(day, altId)}.schedules.${key}`, variant: { day, altId } };
    }
  }
  return { pathPrefix: `schedules.${key}`, variant: null };
}

/** Where a brand-new entry being scheduled onto `day` should be written — that day's
 *  active alternative, if one is live, otherwise the main schedule. Used by add/create so
 *  new attractions/custom-slots/flights land in whichever version of the day is currently
 *  being viewed/edited. */
function resolveWriteTarget(trip: ITrip, day: string | null | undefined, key: string): ScheduleWriteTarget {
  if (day) {
    const altId = trip.activeDayAlternative?.get(day);
    if (altId && trip.dayAlternatives?.has(dayAltKey(day, altId))) {
      return { pathPrefix: `dayAlternatives.${dayAltKey(day, altId)}.schedules.${key}`, variant: { day, altId } };
    }
  }
  return { pathPrefix: `schedules.${key}`, variant: null };
}

export interface ListTripAttractionsParams {
  type?: string | null;
  sort?: string | null;
}

/** Lists attractions for a trip, merging Attraction docs with per-trip schedule overrides,
 *  plus synthesizing custom-slot/flight entries that have no Attraction document. userId is
 *  null for unauthenticated callers (non-private trips are readable without a token). Returns
 *  an empty array (not a 404) when the trip doesn't exist or isn't visible to the caller —
 *  matches the original route's behavior. */
export async function listTripAttractions(
  userId: string | null,
  tripId: string,
  params: ListTripAttractionsParams
): Promise<AttractionShape[]> {
  await dbConnect();

  const tripQuery = userId
    ? {
        _id: tripId,
        $or: [
          { ownerId: userId },
          { "collaborators.userId": userId },
          { isPrivate: { $ne: true } },
        ],
      }
    : { _id: tripId, isPrivate: { $ne: true } };

  const trip = await Trip.findOne(tripQuery);
  if (!trip) return [];

  const { type: typeFilter, sort } = params;

  const query: Record<string, unknown> = { _id: { $in: trip.attractionIds } };
  if (typeFilter) {
    const typeDoc = await AttractionType.findOne({ name: typeFilter }).select("_id");
    if (!typeDoc) return [];
    query.types = typeDoc._id;
  }

  const docs = await Attraction.find(query)
    .populate(["types", "foodStyles", "shopStyles"])
    .sort(sort === "price" ? { price: 1 } : undefined)
    .exec();
  const docsById = new Map(docs.map((doc) => [doc._id.toString(), doc]));
  const visitedIds = await getVisitedIdSet(userId);
  const usedInTripsMap = await getUsedInTripsMap(userId);
  const parentNameMap = await getParentNameMap(docs.map((doc) => doc.parentAttractionId?.toString()));
  const parentPhotoMap = await getParentPhotoMap(docs.map((doc) => doc.parentAttractionId?.toString()));
  const childCountMap = await getChildCountMap(docs.map((doc) => doc._id.toString()));
  const brandMap = await getBrandMap(docs.map((doc) => doc.brandId?.toString()));

  // Group regular-attraction schedule entries by which real document they reference — a
  // real attraction can have multiple instances (see IScheduleEntry.attractionRef), each
  // with its own plannedDate/plannedTime. The legacy/primary instance's schedule key IS the
  // attraction's own id (attractionRef absent); an additional instance's key is a fresh
  // synthetic id with attractionRef pointing back to the real document.
  const entriesByDocId = new Map<string, Array<[string, IScheduleEntry]>>();
  for (const [key, entry] of getEffectiveScheduleEntries(trip)) {
    if (entry?.isCustomSlot || entry?.isFlight) continue; // handled separately below
    const realId = entry?.attractionRef ?? (docsById.has(key) ? key : null);
    if (!realId || !docsById.has(realId)) continue; // stale key / doc no longer linked
    const list = entriesByDocId.get(realId) ?? [];
    list.push([key, entry]);
    entriesByDocId.set(realId, list);
  }

  // One row per instance, grouped under each doc in the query's existing sort order
  // (name/price) so overall ordering is unchanged from before this feature existed.
  const result: AttractionShape[] = [];
  for (const doc of docs) {
    const idStr = doc._id.toString();
    const entries = entriesByDocId.get(idStr);
    const isVisited = visitedIds.has(idStr);
    const usedInTripNames = usedInTripsMap.get(idStr);
    const parentAttractionName = doc.parentAttractionId ? parentNameMap.get(doc.parentAttractionId.toString()) : undefined;
    const parentAttractionPhotoUrl = doc.parentAttractionId ? parentPhotoMap.get(doc.parentAttractionId.toString()) : undefined;
    const childAttractionCount = childCountMap.get(idStr) ?? 0;
    const brand = doc.brandId ? brandMap.get(doc.brandId.toString()) : undefined;
    if (!entries || entries.length === 0) {
      result.push(formatAttraction(doc, null, idStr, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand)); // linked but not yet scheduled
    } else {
      for (const [key, entry] of entries) {
        result.push(formatAttraction(doc, entry, key, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand));
      }
    }
  }

  // Append custom time-slots and flights (schedule-only entries — no Attraction document).
  // toObject({ flattenMaps: true }) bypasses Mongoose strict mode and returns raw
  // MongoDB data including fields not declared in the sub-schema (isCustomSlot, name, etc.).
  type RawEntry = {
    isCustomSlot?: boolean; name?: string; typeNames?: string[];
    price?: number | null; currency?: string; notes?: string;
    plannedDate?: string | null; plannedTime?: string | null;
    actualDurationValue?: string; actualDurationUnit?: "minutes" | "hours";
    isFlight?: boolean; flightNumber?: string; airline?: string;
    departureAirport?: string; arrivalAirport?: string;
    departureTime?: string; arrivalTime?: string; gate?: string; seat?: string;
  };
  const rawTrip = trip.toObject({ flattenMaps: true }) as unknown as {
    schedules?: Record<string, RawEntry>;
    dayAlternatives?: Record<string, { schedules?: Record<string, RawEntry> }>;
    activeDayAlternative?: Record<string, string>;
  };
  const effectiveRawSchedules = getEffectiveRawSchedules(rawTrip) as Record<string, RawEntry>;
  const scheduleOnlyEntries: AttractionShape[] = [];
  for (const [key, entry] of Object.entries(effectiveRawSchedules)) {
    if (entry?.isCustomSlot) {
      scheduleOnlyEntries.push({
        _id: key,
        ownerId: userId ?? "",
        name: entry.name ?? "",
        country: "",
        city: "",
        coordinates: null,
        types: entry.typeNames ?? [],
        price: entry.price ?? null,
        currency: entry.currency ?? "USD",
        notes: entry.notes,
        subtype: "custom-slot",
        plannedDate: entry.plannedDate ?? null,
        plannedTime: entry.plannedTime ?? null,
        actualDurationValue: entry.actualDurationValue,
        actualDurationUnit: entry.actualDurationUnit,
      });
    } else if (entry?.isFlight) {
      scheduleOnlyEntries.push({
        _id: key,
        ownerId: userId ?? "",
        name: entry.name ?? "",
        country: "",
        city: "",
        coordinates: null,
        types: ["Flight"],
        price: entry.price ?? null,
        currency: entry.currency ?? "USD",
        notes: entry.notes,
        subtype: "flight",
        flightNumber: entry.flightNumber,
        airline: entry.airline,
        departureAirport: entry.departureAirport,
        arrivalAirport: entry.arrivalAirport,
        departureTime: entry.departureTime,
        arrivalTime: entry.arrivalTime,
        gate: entry.gate,
        seat: entry.seat,
        plannedDate: entry.plannedDate ?? null,
        plannedTime: entry.plannedTime ?? null,
        actualDurationValue: entry.actualDurationValue,
        actualDurationUnit: entry.actualDurationUnit,
      });
    }
  }

  return [...result, ...scheduleOnlyEntries];
}

export interface AddAttractionToTripInput {
  existingAttractionId?: string;
  /** When true and this attraction is already linked to the trip, create an additional
   *  scheduled instance (synthetic key + attractionRef) instead of returning the existing
   *  single instance unchanged. See IScheduleEntry.attractionRef. */
  allowDuplicate?: boolean;
  name?: string;
  country?: string;
  city?: string;
  coordinates?: { lat: number; lng: number } | null;
  types?: string[];
  durationValue?: string;
  durationUnit?: "minutes" | "hours";
  price?: number | null;
  currency?: string;
  openingHours?: OpeningHours;
  openingMonths?: number[];
  notes?: string;
  photoUrl?: string;
  photoCrop?: { x: number; y: number; w: number; h: number };
  websiteUrl?: string;
  subtype?: "residence" | "flight" | "custom-slot";
  residenceType?: string;
  checkInDate?: string;
  checkOutDate?: string;
  flightNumber?: string;
  airline?: string;
  departureAirport?: string;
  arrivalAirport?: string;
  departureTime?: string;
  arrivalTime?: string;
  gate?: string;
  seat?: string;
  plannedDate?: string | null;
  plannedTime?: string | null;
  actualDurationValue?: string;
  actualDurationUnit?: "minutes" | "hours";
}

export interface AddAttractionToTripResult {
  data: AttractionShape;
  status: number;
}

/** Adds an attraction to a trip's itinerary. Three branches: custom-slot, flight (both
 *  schedule-only entries with no backing Attraction document), and existing/new attraction
 *  (with residence-specific schedule override handling). */
export async function addAttractionToTrip(
  payload: JwtPayload,
  tripId: string,
  body: AddAttractionToTripInput
): Promise<AddAttractionToTripResult> {
  const trip = await getAuthedTrip(payload, tripId);

  const { existingAttractionId, allowDuplicate, name, country, city, coordinates, types, durationValue, durationUnit,
    price, currency, openingHours, openingMonths, notes, photoUrl, photoCrop, websiteUrl,
    subtype, residenceType, checkInDate, checkOutDate,
    flightNumber, airline, departureAirport, arrivalAirport, departureTime, arrivalTime, gate, seat,
    plannedDate, plannedTime, actualDurationValue, actualDurationUnit } = body;

  let attraction: IAttraction;

  if (subtype === "custom-slot") {
    if (!name?.trim()) {
      throw badRequest("name is required");
    }
    const customSlotId = `cs-${new Types.ObjectId().toString()}`;
    const { pathPrefix: customSlotPath } = resolveWriteTarget(trip, plannedDate, customSlotId);
    // Use findByIdAndUpdate + $set to bypass Mongoose strict mode — trip.schedules.set()
    // + trip.save() would strip any fields not in the cached sub-schema.
    await Trip.findByIdAndUpdate(tripId, {
      $set: {
        [customSlotPath]: {
          plannedDate: plannedDate ?? null,
          plannedTime: plannedTime ?? null,
          actualDurationValue: actualDurationValue || undefined,
          actualDurationUnit: actualDurationUnit || undefined,
          isCustomSlot: true,
          name: name.trim(),
          typeNames: types ?? [],
          price: price ?? null,
          currency: currency || "USD",
          notes: notes || undefined,
        },
      },
    });

    return {
      status: 201,
      data: {
        _id: customSlotId,
        ownerId: payload.userId,
        name: name.trim(),
        country: "",
        city: "",
        coordinates: null,
        types: types ?? [],
        price: price ?? null,
        currency: currency || "USD",
        notes: notes || undefined,
        subtype: "custom-slot",
        plannedDate: plannedDate ?? null,
        plannedTime: plannedTime ?? null,
        actualDurationValue: actualDurationValue || undefined,
        actualDurationUnit: actualDurationUnit || undefined,
      } satisfies AttractionShape,
    };
  } else if (subtype === "flight") {
    if (!name?.trim()) {
      throw badRequest("name is required");
    }
    const flightId = `fl-${new Types.ObjectId().toString()}`;
    const { pathPrefix: flightPath } = resolveWriteTarget(trip, plannedDate, flightId);
    // Flights are trip-scoped only — never create a global Attraction document, so
    // flights can never collide (by name) across trips or be picked from another
    // trip's existing-attractions list. Mirrors the custom-slot pattern above.
    await Trip.findByIdAndUpdate(tripId, {
      $set: {
        [flightPath]: {
          plannedDate: plannedDate ?? null,
          plannedTime: plannedTime ?? null,
          actualDurationValue: actualDurationValue || undefined,
          actualDurationUnit: actualDurationUnit || undefined,
          isFlight: true,
          name: name.trim(),
          price: price ?? null,
          currency: currency || "USD",
          notes: notes || undefined,
          flightNumber: flightNumber || undefined,
          airline: airline || undefined,
          departureAirport: departureAirport || undefined,
          arrivalAirport: arrivalAirport || undefined,
          departureTime: departureTime || undefined,
          arrivalTime: arrivalTime || undefined,
          gate: gate || undefined,
          seat: seat || undefined,
        },
      },
    });

    return {
      status: 201,
      data: {
        _id: flightId,
        ownerId: payload.userId,
        name: name.trim(),
        country: "",
        city: "",
        coordinates: null,
        types: ["Flight"],
        price: price ?? null,
        currency: currency || "USD",
        notes: notes || undefined,
        subtype: "flight",
        flightNumber,
        airline,
        departureAirport,
        arrivalAirport,
        departureTime,
        arrivalTime,
        gate,
        seat,
        plannedDate: plannedDate ?? null,
        plannedTime: plannedTime ?? null,
        actualDurationValue: actualDurationValue || undefined,
        actualDurationUnit: actualDurationUnit || undefined,
      } satisfies AttractionShape,
    };
  } else if (existingAttractionId) {
    const found = await Attraction.findById(existingAttractionId);
    if (!found) {
      throw notFound("Attraction not found");
    }
    attraction = found;
  } else {
    if (!name?.trim() || !country?.trim() || !city?.trim()) {
      throw badRequest("name, country, and city are required");
    }

    const found = await Attraction.findOne(
      { name: name.trim(), country: country.trim() },
      undefined,
      { collation: { locale: "en", strength: 2 } }
    );

    if (found) {
      attraction = found;
    } else {
      const typeIds = types?.length
        ? (await AttractionType.find({ name: { $in: types } }).select("_id")).map((d) => d._id)
        : [];

      // Residences only carry reusable, place-level data on the shared document (name,
      // location, residenceType) — a stay's dates/price/notes are specific to THIS trip's
      // booking, so they're written only to this trip's schedule entry below, never here.
      const isResidence = subtype === "residence";
      try {
        attraction = await Attraction.create({
          ownerId: payload.userId,
          name: name.trim(),
          country: country.trim(),
          city: city.trim(),
          coordinates: coordinates ?? null,
          types: typeIds,
          durationValue: durationValue || undefined,
          durationUnit: durationUnit || undefined,
          price: isResidence ? null : (price ?? null),
          currency: currency || "USD",
          openingHours: openingHours ?? undefined,
          openingMonths: openingMonths?.length ? openingMonths : undefined,
          notes: isResidence ? undefined : (notes || undefined),
          photoUrl: photoUrl || undefined,
          photoCrop: photoUrl ? photoCrop : undefined,
          websiteUrl: websiteUrl || undefined,
          subtype: subtype || undefined,
          residenceType: residenceType || undefined,
        });
      } catch (err) {
        throwIfDuplicateKeyError(err);
      }
    }
  }

  const attractionId = attraction._id.toString();
  const isVisited = await isAttractionVisited(payload.userId, attractionId);
  const parentAttractionName = await getParentName(attraction.parentAttractionId?.toString());
  const parentAttractionPhotoUrl = await getParentPhoto(attraction.parentAttractionId?.toString());
  const childAttractionCount = await getChildCount(attractionId);
  const brand = await getBrand(attraction.brandId?.toString());

  const alreadyLinked = trip.attractionIds.some(
    (id) => id.toString() === attractionId
  );
  if (alreadyLinked) {
    if (allowDuplicate) {
      const instanceKey = `at-${new Types.ObjectId().toString()}`;
      const scheduleEntry: IScheduleEntry = {
        plannedDate: plannedDate ?? null,
        plannedTime: plannedTime ?? null,
        actualDurationValue: actualDurationValue || undefined,
        actualDurationUnit: actualDurationUnit || undefined,
        attractionRef: attractionId,
        ...(subtype === "residence" ? {
          checkInDate: checkInDate || undefined,
          checkOutDate: checkOutDate || undefined,
          price: price ?? undefined,
          currency: currency || undefined,
          notes: notes || undefined,
        } : {}),
      };
      const { pathPrefix: instancePath } = resolveWriteTarget(trip, plannedDate, instanceKey);
      // Use findByIdAndUpdate + $set, not trip.save() — trip.schedules is a Map-typed
      // field and .save() can silently no-op on Map mutations (see docs/LEARNINGS.md).
      await Trip.findByIdAndUpdate(tripId, {
        $set: { [instancePath]: scheduleEntry },
      });
      await attraction.populate(["types", "foodStyles", "shopStyles"]);
      const usedInTripNames = await getUsedInTripNames(payload.userId, attractionId);
      return { status: 201, data: formatAttraction(attraction, scheduleEntry, instanceKey, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand) };
    }
    const schedule = getScheduleEntry(trip, attractionId);
    await attraction.populate(["types", "foodStyles", "shopStyles"]);
    const usedInTripNames = await getUsedInTripNames(payload.userId, attractionId);
    return { status: 200, data: formatAttraction(attraction, schedule ?? null, undefined, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand) };
  }

  const scheduleEntry: IScheduleEntry = {
    plannedDate: plannedDate ?? null,
    plannedTime: plannedTime ?? null,
    actualDurationValue: actualDurationValue || undefined,
    actualDurationUnit: actualDurationUnit || undefined,
    // A residence's stay dates/price/notes are specific to THIS trip's booking — they
    // must never be written onto the shared Attraction document, which other trips may
    // also reference (or come to reference later). Store them on the schedule entry
    // instead; formatAttraction prefers this override over the document's value. Applies
    // whether this is a brand-new residence or an existing one picked from another trip.
    ...(subtype === "residence" ? {
      checkInDate: checkInDate || undefined,
      checkOutDate: checkOutDate || undefined,
      price: price ?? undefined,
      currency: currency || undefined,
      notes: notes || undefined,
    } : {}),
  };
  const { pathPrefix: newLinkPath } = resolveWriteTarget(trip, plannedDate, attractionId);
  // $addToSet for attractionIds (the trip-wide library link, unaffected by alternatives)
  // and $set for the schedule entry, in one write — not trip.save(), since trip.schedules
  // is a Map-typed field and .save() can silently no-op on Map mutations (see
  // docs/LEARNINGS.md); the same risk applies to dayAlternatives' nested Map.
  await Trip.findByIdAndUpdate(tripId, {
    $addToSet: { attractionIds: attraction._id },
    $set: { [newLinkPath]: scheduleEntry },
  });
  await attraction.populate(["types", "foodStyles", "shopStyles"]);

  const usedInTripNames = await getUsedInTripNames(payload.userId, attractionId);
  return { status: 201, data: formatAttraction(attraction, scheduleEntry, undefined, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand) };
}

export interface UpdateTripAttractionScheduleInput {
  plannedDate?: string | null;
  plannedTime?: string | null;
  actualDurationValue?: string;
  actualDurationUnit?: "minutes" | "hours";
  // Per-trip override fields, valid for any attraction (formatAttraction always
  // prefers the schedule value over the shared document's) — used e.g. by residences,
  // whose stay dates/price/notes are specific to this trip's booking.
  price?: number | null;
  currency?: string;
  /** How many of each of the linked attraction's `prices` tiers are selected for the trip
   *  Costs tab total. Per-trip — see `IScheduleEntry.priceTierQuantities`. */
  priceTierQuantities?: { label: string; quantity: number; product?: string; visitorType?: string }[];
  notes?: string;
  checkInDate?: string;
  checkOutDate?: string;
  // Custom time-slot fields (only when attractionId starts with "cs-")
  name?: string;
  typeNames?: string[];
  // Flight fields (only when attractionId starts with "fl-")
  flightNumber?: string;
  airline?: string;
  departureAirport?: string;
  arrivalAirport?: string;
  departureTime?: string;
  arrivalTime?: string;
  gate?: string;
  seat?: string;
}

/** Update trip-specific schedule for one attraction (or all fields for a custom time-slot /
 *  flight, which live only in the schedule map). */
export async function updateTripAttractionSchedule(
  payload: JwtPayload,
  tripId: string,
  attractionId: string,
  body: UpdateTripAttractionScheduleInput
): Promise<AttractionShape> {
  await dbConnect();

  // Needs the full document (not just an existence check) — locating which schedule map
  // this entry actually lives in requires reading activeDayAlternative/dayAlternatives.
  const trip = await Trip.findOne({
    _id: tripId,
    $or: [
      { ownerId: payload.userId },
      { "collaborators.userId": payload.userId },
    ],
  });
  if (!trip) throw notFound("Trip not found");

  const isCustomSlot = attractionId.startsWith("cs-");
  const isFlight = attractionId.startsWith("fl-");

  let { pathPrefix, variant } = locateScheduleEntry(trip, attractionId);

  // Scheduling an entry onto a day must land it in that day's LIVE schedule (the active
  // alternative, if one is set), not wherever the entry happened to be before — otherwise
  // an unscheduled attraction assigned from an alternative view ends up on the main
  // schedule. Move the whole entry to the target map when the write location changes.
  if (body.plannedDate !== undefined) {
    const target = resolveWriteTarget(trip, body.plannedDate, attractionId);
    if (target.pathPrefix !== pathPrefix) {
      const raw = trip.toObject({ flattenMaps: true }) as unknown as {
        schedules?: Record<string, Record<string, unknown>>;
        dayAlternatives?: Record<string, { schedules?: Record<string, Record<string, unknown>> }>;
      };
      const currentEntry = variant
        ? raw.dayAlternatives?.[dayAltKey(variant.day, variant.altId)]?.schedules?.[attractionId]
        : raw.schedules?.[attractionId];
      if (currentEntry) {
        await Trip.findByIdAndUpdate(tripId, {
          $set: { [target.pathPrefix]: { ...currentEntry, plannedDate: body.plannedDate } },
          $unset: { [pathPrefix]: "" },
        });
        pathPrefix = target.pathPrefix;
        variant = target.variant;
      }
    }
  }

  // Build a $set using deep dot-notation paths so MongoDB patches fields in-place.
  const scheduleSet: Record<string, unknown> = {};
  const p = pathPrefix;
  if (body.plannedDate !== undefined) scheduleSet[`${p}.plannedDate`] = body.plannedDate;
  if (body.plannedTime !== undefined) scheduleSet[`${p}.plannedTime`] = body.plannedTime;
  if (body.actualDurationValue !== undefined) scheduleSet[`${p}.actualDurationValue`] = body.actualDurationValue;
  if (body.actualDurationUnit !== undefined) scheduleSet[`${p}.actualDurationUnit`] = body.actualDurationUnit;
  if (body.price !== undefined) scheduleSet[`${p}.price`] = body.price;
  if (body.currency !== undefined) scheduleSet[`${p}.currency`] = body.currency;
  if (body.priceTierQuantities !== undefined) scheduleSet[`${p}.priceTierQuantities`] = body.priceTierQuantities;
  if (body.notes !== undefined) scheduleSet[`${p}.notes`] = body.notes;
  if (body.checkInDate !== undefined) scheduleSet[`${p}.checkInDate`] = body.checkInDate;
  if (body.checkOutDate !== undefined) scheduleSet[`${p}.checkOutDate`] = body.checkOutDate;

  if (isCustomSlot) {
    if (body.name !== undefined) scheduleSet[`${p}.name`] = body.name;
    if (body.typeNames !== undefined) scheduleSet[`${p}.typeNames`] = body.typeNames;
  }

  if (isFlight) {
    if (body.name !== undefined) scheduleSet[`${p}.name`] = body.name;
    if (body.flightNumber !== undefined) scheduleSet[`${p}.flightNumber`] = body.flightNumber;
    if (body.airline !== undefined) scheduleSet[`${p}.airline`] = body.airline;
    if (body.departureAirport !== undefined) scheduleSet[`${p}.departureAirport`] = body.departureAirport;
    if (body.arrivalAirport !== undefined) scheduleSet[`${p}.arrivalAirport`] = body.arrivalAirport;
    if (body.departureTime !== undefined) scheduleSet[`${p}.departureTime`] = body.departureTime;
    if (body.arrivalTime !== undefined) scheduleSet[`${p}.arrivalTime`] = body.arrivalTime;
    if (body.gate !== undefined) scheduleSet[`${p}.gate`] = body.gate;
    if (body.seat !== undefined) scheduleSet[`${p}.seat`] = body.seat;
  }

  const updatedTrip = await Trip.findByIdAndUpdate(
    tripId,
    { $set: scheduleSet },
    { new: true }
  );

  if (isCustomSlot) {
    // Use toObject({ flattenMaps: true }) to bypass Mongoose strict mode — schedules.get()
    // returns a sub-document that strips fields absent from the cached sub-schema.
    type RawEntry = {
      isCustomSlot?: boolean; name?: string; typeNames?: string[];
      price?: number | null; currency?: string; notes?: string;
      plannedDate?: string | null; plannedTime?: string | null;
      actualDurationValue?: string; actualDurationUnit?: "minutes" | "hours";
    };
    const rawTrip = updatedTrip?.toObject({ flattenMaps: true }) as unknown as {
      schedules?: Record<string, RawEntry>;
      dayAlternatives?: Record<string, { schedules?: Record<string, RawEntry> }>;
    } | null;
    const entry = variant
      ? rawTrip?.dayAlternatives?.[dayAltKey(variant.day, variant.altId)]?.schedules?.[attractionId]
      : rawTrip?.schedules?.[attractionId];
    if (!entry) throw notFound("Custom slot not found");
    return {
      _id: attractionId,
      ownerId: payload.userId,
      name: entry.name ?? "",
      country: "",
      city: "",
      coordinates: null,
      types: entry.typeNames ?? [],
      price: entry.price ?? null,
      currency: entry.currency ?? "USD",
      notes: entry.notes,
      subtype: "custom-slot",
      plannedDate: entry.plannedDate ?? null,
      plannedTime: entry.plannedTime ?? null,
      actualDurationValue: entry.actualDurationValue,
      actualDurationUnit: entry.actualDurationUnit,
    } satisfies AttractionShape;
  }

  if (isFlight) {
    // Same technique as the custom-slot branch above — bypass Mongoose strict mode
    // to read back fields not declared in the cached sub-schema.
    type RawFlightEntry = {
      isFlight?: boolean; name?: string;
      price?: number | null; currency?: string; notes?: string;
      plannedDate?: string | null; plannedTime?: string | null;
      actualDurationValue?: string; actualDurationUnit?: "minutes" | "hours";
      flightNumber?: string; airline?: string;
      departureAirport?: string; arrivalAirport?: string;
      departureTime?: string; arrivalTime?: string; gate?: string; seat?: string;
    };
    const rawTrip = updatedTrip?.toObject({ flattenMaps: true }) as unknown as {
      schedules?: Record<string, RawFlightEntry>;
      dayAlternatives?: Record<string, { schedules?: Record<string, RawFlightEntry> }>;
    } | null;
    const entry = variant
      ? rawTrip?.dayAlternatives?.[dayAltKey(variant.day, variant.altId)]?.schedules?.[attractionId]
      : rawTrip?.schedules?.[attractionId];
    if (!entry) throw notFound("Flight not found");
    return {
      _id: attractionId,
      ownerId: payload.userId,
      name: entry.name ?? "",
      country: "",
      city: "",
      coordinates: null,
      types: ["Flight"],
      price: entry.price ?? null,
      currency: entry.currency ?? "USD",
      notes: entry.notes,
      subtype: "flight",
      flightNumber: entry.flightNumber,
      airline: entry.airline,
      departureAirport: entry.departureAirport,
      arrivalAirport: entry.arrivalAirport,
      departureTime: entry.departureTime,
      arrivalTime: entry.arrivalTime,
      gate: entry.gate,
      seat: entry.seat,
      plannedDate: entry.plannedDate ?? null,
      plannedTime: entry.plannedTime ?? null,
      actualDurationValue: entry.actualDurationValue,
      actualDurationUnit: entry.actualDurationUnit,
    } satisfies AttractionShape;
  }

  const updatedSchedule = variant
    ? updatedTrip?.dayAlternatives?.get(dayAltKey(variant.day, variant.altId))?.schedules?.get(attractionId) ?? null
    : updatedTrip?.schedules?.get(attractionId) ?? null;
  // A 2nd+ scheduled instance's key is synthetic (not a real Attraction id) — attractionRef
  // points back to the shared document. The primary instance's key IS the real id.
  const realAttractionId = updatedSchedule?.attractionRef ?? attractionId;
  const attraction = await Attraction.findById(realAttractionId);
  if (!attraction) throw notFound("Attraction not found");
  const isVisited = await isAttractionVisited(payload.userId, realAttractionId);
  const usedInTripNames = await getUsedInTripNames(payload.userId, realAttractionId);
  const parentAttractionName = await getParentName(attraction.parentAttractionId?.toString());
  const parentAttractionPhotoUrl = await getParentPhoto(attraction.parentAttractionId?.toString());
  const childAttractionCount = await getChildCount(realAttractionId);
  const brand = await getBrand(attraction.brandId?.toString());

  return formatAttraction(attraction, updatedSchedule, attractionId, isVisited, usedInTripNames, parentAttractionName, childAttractionCount, parentAttractionPhotoUrl, brand);
}

/** Unlink attraction from this trip (or remove a custom time-slot / flight entirely).
 *  Regular Attraction documents are NOT deleted from the DB — they remain global entities. */
export async function removeAttractionFromTrip(
  payload: JwtPayload,
  tripId: string,
  attractionId: string
): Promise<void> {
  await dbConnect();

  const trip = await Trip.findOne({
    _id: tripId,
    $or: [
      { ownerId: payload.userId },
      { "collaborators.userId": payload.userId },
    ],
  });
  if (!trip) throw notFound("Trip not found");

  const { pathPrefix, variant } = locateScheduleEntry(trip, attractionId);
  const entryExists = variant
    ? !!trip.dayAlternatives?.get(dayAltKey(variant.day, variant.altId))?.schedules?.has(attractionId)
    : !!trip.schedules?.has(attractionId);

  if (attractionId.startsWith("cs-") || attractionId.startsWith("fl-")) {
    // Custom time-slot / flight: exists only in a schedule map — no attractionIds entry
    // to remove. $unset, not trip.save(), avoids the Map-mutation pitfall (see
    // docs/LEARNINGS.md) — applies the same whether this lives in the main schedule or an
    // alternative's.
    if (entryExists) {
      await Trip.findByIdAndUpdate(tripId, { $unset: { [pathPrefix]: "" } });
    }
    return;
  }

  // A 2nd+ scheduled instance's key is synthetic and attractionRef holds the shared
  // document's real id; the primary instance's key IS that real id (attractionRef absent).
  const entry = getScheduleEntry(trip, attractionId);
  const realAttractionId = entry?.attractionRef ?? attractionId;

  if (entryExists) {
    await Trip.findByIdAndUpdate(tripId, { $unset: { [pathPrefix]: "" } });
  }

  // Only unlink the shared document from the trip if no other instance — in the main
  // schedule OR any alternative's, primary key or another attractionRef pointing at it —
  // still references it. Removing one instance must not break siblings scheduled
  // elsewhere from the same attraction.
  const stillReferenced =
    [...(trip.schedules?.entries() ?? [])].some(
      ([key, e]) => key !== attractionId && (key === realAttractionId || e?.attractionRef === realAttractionId)
    ) ||
    [...(trip.dayAlternatives?.values() ?? [])].some((alt) =>
      [...(alt.schedules?.entries() ?? [])].some(
        ([key, e]) => key !== attractionId && (key === realAttractionId || e?.attractionRef === realAttractionId)
      )
    );
  if (!stillReferenced) {
    await Trip.findByIdAndUpdate(tripId, { $pull: { attractionIds: realAttractionId } });
  }
}

// ── Day alternatives — CRUD ────────────────────────────────────────────────────────────

export interface DayAlternativeShape {
  id: string;
  day: string;
  name: string;
}

function formatDayAlternative(alt: { id: string; day: string; name: string }): DayAlternativeShape {
  return { id: alt.id, day: alt.day, name: alt.name };
}

/** Creates a new alternative plan for `day`, starting as a deep copy of whatever is
 *  currently live for that day (the main schedule, or another alternative if one's
 *  already active — "the schedule of that day" means whatever's actually showing).
 *  Becomes the active one for that day immediately, so it's what the calendar, map,
 *  costs, and alerts resolve into right away — the user lands in the copy ready to edit,
 *  rather than having to switch to it as a separate step. */
export async function createDayAlternative(
  payload: JwtPayload,
  tripId: string,
  day: unknown
): Promise<DayAlternativeShape> {
  const trip = await getAuthedTrip(payload, tripId);

  if (typeof day !== "string" || !day.trim()) {
    throw badRequest("day is required");
  }

  // Whatever's currently live for this day — main schedule entries, or another
  // alternative's, if one's already active — becomes the new alternative's starting point.
  const sourceEntries = getEffectiveScheduleEntries(trip).filter(([, entry]) => entry?.plannedDate === day);

  const existingForDay = [...(trip.dayAlternatives?.values() ?? [])].filter((a) => a.day === day);
  const altId = new Types.ObjectId().toString();
  const name = `Alternative ${existingForDay.length + 1}`;
  // entry is a Mongoose subdocument (from trip.schedules.get()/.entries()), not a plain
  // object — structuredClone() throws on it (functions/symbols aren't cloneable). A JSON
  // round-trip both clones and strips it down to a plain object in one step.
  //
  // Each copy gets a FRESH key, never the source's own — reusing the source key would let
  // the same key exist in two different alternatives' (or an alternative's and the main
  // schedule's) maps at once whenever that attraction also has an entry elsewhere (e.g. it
  // was later unassigned to "no day" within another day's alternative, rather than fully
  // removed). locateScheduleEntry/resolveWriteTarget identify an entry by key alone, so a
  // shared key would make edits/removals land on whichever one they happen to scan first —
  // silently wrong. A fresh key per copy, same pattern as a duplicate schedule instance
  // (attractionRef pointing back to the real doc for a regular attraction), keeps every key
  // in every schedule map trip-wide unambiguous.
  const schedules: Record<string, IScheduleEntry> = {};
  for (const [key, entry] of sourceEntries) {
    const plain = JSON.parse(JSON.stringify(entry)) as IScheduleEntry;
    const isScheduleOnly = plain.isCustomSlot || plain.isFlight;
    const newKey = isScheduleOnly
      ? `${key.startsWith("fl-") ? "fl" : "cs"}-${new Types.ObjectId().toString()}`
      : `at-${new Types.ObjectId().toString()}`;
    if (!isScheduleOnly) {
      plain.attractionRef = plain.attractionRef ?? key;
    }
    schedules[newKey] = plain;
  }

  await Trip.findByIdAndUpdate(tripId, {
    $set: {
      [`dayAlternatives.${dayAltKey(day, altId)}`]: { id: altId, day, name, schedules },
      [`activeDayAlternative.${day}`]: altId,
    },
  });

  return { id: altId, day, name };
}

/** altId (a fresh ObjectId string) is unique on its own — every route below identifies
 *  an alternative by altId alone and looks its day up here, so callers never need to pass
 *  day redundantly alongside it. */
function findAlternativeById(trip: ITrip, altId: string) {
  return [...(trip.dayAlternatives?.values() ?? [])].find((a) => a.id === altId) ?? null;
}

/** Renames an existing alternative. */
export async function renameDayAlternative(
  payload: JwtPayload,
  tripId: string,
  altId: string,
  name: unknown
): Promise<DayAlternativeShape> {
  const trip = await getAuthedTrip(payload, tripId);

  if (typeof name !== "string" || !name.trim()) {
    throw badRequest("name is required");
  }
  const alt = findAlternativeById(trip, altId);
  if (!alt) throw notFound("Alternative not found");

  await Trip.findByIdAndUpdate(tripId, {
    $set: { [`dayAlternatives.${dayAltKey(alt.day, altId)}.name`]: name.trim() },
  });

  return formatDayAlternative({ ...alt, name: name.trim() });
}

/** Deletes an alternative. If it was the active one for its day, the day reverts to its
 *  main schedule (activeDayAlternative entry is cleared too). */
export async function deleteDayAlternative(
  payload: JwtPayload,
  tripId: string,
  altId: string
): Promise<void> {
  const trip = await getAuthedTrip(payload, tripId);

  const alt = findAlternativeById(trip, altId);
  if (!alt) throw notFound("Alternative not found");

  const unset: Record<string, string> = { [`dayAlternatives.${dayAltKey(alt.day, altId)}`]: "" };
  if (trip.activeDayAlternative?.get(alt.day) === altId) {
    unset[`activeDayAlternative.${alt.day}`] = "";
  }
  await Trip.findByIdAndUpdate(tripId, { $unset: unset });
}

/** Activates or deactivates an alternative. Activating makes it the live version of its
 *  day; deactivating reverts that day to its main schedule. This is the single switch
 *  every reader (calendar, map, costs, alerts) resolves through (see
 *  getEffectiveScheduleEntries), so this is all it takes for the choice to show up
 *  everywhere. */
export async function setDayAlternativeActive(
  payload: JwtPayload,
  tripId: string,
  altId: string,
  active: boolean
): Promise<void> {
  const trip = await getAuthedTrip(payload, tripId);

  const alt = findAlternativeById(trip, altId);
  if (!alt) throw notFound("Alternative not found");

  if (active) {
    await Trip.findByIdAndUpdate(tripId, { $set: { [`activeDayAlternative.${alt.day}`]: altId } });
  } else {
    await Trip.findByIdAndUpdate(tripId, { $unset: { [`activeDayAlternative.${alt.day}`]: "" } });
  }
}

// ── Day alternatives — read-only side-by-side comparison ───────────────────────────────

export interface DayAlternativeCompareItem {
  key: string;
  name: string;
  plannedTime: string | null;
  durationValue?: string;
  durationUnit?: "minutes" | "hours";
  price: number | null;
  currency?: string;
  /** The real Attraction document's id, for a regular attraction — lets the client open
   *  its full detail card. Null for a custom slot or flight, which has no such document;
   *  those are opened from the item's own fields instead (see `subtype`). */
  attractionId: string | null;
  subtype?: "custom-slot" | "flight";
  /** Icon name (as IconPicker/renderTypeIcon expects) for the item's first type —
   *  resolved server-side so the client doesn't need its own types lookup just for this. */
  typeIcon?: string;
}

export interface DayAlternativeCompareVersion {
  /** null identifies the main schedule; otherwise an alternative's id. */
  id: string | null;
  name: string;
  isActive: boolean;
  items: DayAlternativeCompareItem[];
}

/** Every version of `day` — the main schedule plus every alternative ever created for it
 *  — each resolved into a light, display-only item list (name/time/duration/price, no
 *  photos/brand/parent/etc.), for a read-only side-by-side comparison view. Doesn't go
 *  through getEffectiveScheduleEntries on purpose: that resolves only the ACTIVE version
 *  per day, but comparing means showing every version regardless of which is active. */
export async function getDayAlternativeComparison(
  payload: JwtPayload,
  tripId: string,
  day: string
): Promise<DayAlternativeCompareVersion[]> {
  const trip = await getAuthedTrip(payload, tripId);

  const activeAltId = trip.activeDayAlternative?.get(day) ?? null;
  const dayAlts = [...(trip.dayAlternatives?.values() ?? [])].filter((a) => a.day === day);

  const versionEntries: Array<{ id: string | null; name: string; entries: Array<[string, IScheduleEntry]> }> = [
    {
      id: null,
      name: "Main schedule",
      entries: [...(trip.schedules?.entries() ?? [])].filter(([, e]) => e?.plannedDate === day),
    },
    ...dayAlts.map((alt) => ({
      id: alt.id,
      name: alt.name,
      entries: [...(alt.schedules?.entries() ?? [])].filter(([, e]) => e?.plannedDate === day),
    })),
  ];

  // Resolve every real-attraction name/price up front in one query, shared across versions.
  const realIds = new Set<string>();
  for (const v of versionEntries) {
    for (const [key, entry] of v.entries) {
      if (entry?.isCustomSlot || entry?.isFlight) continue;
      realIds.add(entry?.attractionRef ?? key);
    }
  }
  const docs = await Attraction.find({ _id: { $in: [...realIds] } })
    .select("name price currency types")
    .populate<{ types: { icon?: string }[] }>("types", "icon");
  const docsById = new Map(docs.map((d) => [d._id.toString(), d]));

  return versionEntries.map((v) => ({
    id: v.id,
    name: v.name,
    isActive: v.id === activeAltId,
    items: v.entries
      .map(([key, entry]): DayAlternativeCompareItem | null => {
        if (entry?.isCustomSlot || entry?.isFlight) {
          return {
            key,
            name: entry.name ?? "",
            plannedTime: entry.plannedTime ?? null,
            durationValue: entry.actualDurationValue,
            durationUnit: entry.actualDurationUnit,
            price: entry.price ?? null,
            currency: entry.currency,
            attractionId: null,
            subtype: entry.isFlight ? "flight" : "custom-slot",
            typeIcon: entry.isFlight ? "Plane" : "Coffee",
          };
        }
        const realId = entry?.attractionRef ?? key;
        const doc = docsById.get(realId) as (IAttraction & { types: { icon?: string }[] }) | undefined;
        if (!doc) return null; // stale reference — doc no longer exists
        return {
          key,
          name: doc.name,
          plannedTime: entry?.plannedTime ?? null,
          durationValue: entry?.actualDurationValue,
          durationUnit: entry?.actualDurationUnit,
          price: entry?.price ?? doc.price ?? null,
          currency: entry?.currency ?? doc.currency,
          attractionId: realId,
          typeIcon: doc.types?.[0]?.icon,
        };
      })
      .filter((item): item is DayAlternativeCompareItem => !!item)
      .sort((a, b) => (a.plannedTime ?? "99:99").localeCompare(b.plannedTime ?? "99:99")),
  }));
}
