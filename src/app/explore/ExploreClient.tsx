"use client";

import dynamic from "next/dynamic";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo, useCallback, useRef, useId } from "react";
import { Globe, Plus, ChevronLeft, ChevronDown, SlidersHorizontal, X, Ruler, Footprints, Car, Bus, Loader2, Search, Check, Map as MapIcon, LayoutGrid, ChevronRight, Luggage, BadgeCheck } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/contexts/ToastContext";
import { useAttractionTypes, useFoodStyles, useShopStyles } from "@/hooks";
import {
  getCities, getAttractionsByCity, getAttractionsByCountry, getAllAttractions, getAttraction, createAttraction, updateAttraction, deleteAttraction,
  fetchRouteLeg, formatLegDuration, formatStepDuration,
  searchLocation, addAttractionToTrip,
  markAttractionVisited, unmarkAttractionVisited,
  ApiError,
} from "@/services";
import type { TravelMode, RouteLeg } from "@/services";
import { AttractionDetailModal, NewAttractionModal, TripPickerModal, Spinner, FormErrorBanner, AttractionFilter, AttractionGridCard, attractionToFormData } from "@/components";
import type { AttractionFormData } from "@/components";
import type { Attraction } from "@/types/attraction";
import type { Trip } from "@/types/trip";
import { matchesVerifiedFilter, type VerifiedFilterValue } from "@/lib";
import { EXPLORE_GRID_CARD_MIN_WIDTH_PX, EXPLORE_GRID_GAP_PX, EXPLORE_GRID_ROWS_PER_PAGE, EXPLORE_GRID_MIN_PAGE_SIZE } from "@/config/ui";
import { parseExploreUrlState, buildExploreSearchParams } from "./ExploreClient.utils";
import { CountryFlag } from "@/components/CountryFlag";
import styles from "./ExploreClient.module.css";

interface LocationSearchResult {
  lat: string;
  lon: string;
  display_name: string;
}

export type MeasurePoint =
  | { kind: "attraction"; attraction: Attraction }
  | { kind: "custom"; lat: number; lng: number };

function measurePointCoord(p: MeasurePoint): { lat: number; lng: number } | null {
  return p.kind === "attraction" ? p.attraction.coordinates ?? null : { lat: p.lat, lng: p.lng };
}

function measurePointLabel(p: MeasurePoint): string {
  return p.kind === "attraction" ? p.attraction.name : "Dropped pin";
}

const ExploreMapWidget = dynamic(
  () => import("./ExploreMapWidget").then((m) => ({ default: m.ExploreMapWidget })),
  {
    ssr: false,
    loading: () => <Spinner centered />,
  }
);

export interface CityEntry {
  name: string;
  country: string;
  /** Region this city belongs to, if any (e.g. "Black Forest", "US-NY") — absent for a
   *  city with no region set. Uniform across a city's attractions in practice. */
  region?: string;
  lat: number;
  lng: number;
  count: number;
  /** Exact intersection counts across all three boolean filter dimensions (visited ×
   *  usedInTrip × verified — visited/usedInTrip are 0 for an anonymous/unauthenticated
   *  request), keyed "vuf" — each digit 1/0 in that order, e.g. "101" = visited, not used
   *  in a trip, verified. Lets combinedCount() below answer "how many attractions match
   *  ALL currently-active filters at once", which a flat per-dimension count can't (it
   *  only knows "at least one attraction matches X"). */
  buckets: Record<string, number>;
}

export interface CountryEntry {
  name: string;
  lat: number;
  lng: number;
  count: number;
  radius: number; // metres — based on max city spread, min 150 km
}

/** A region groups a cluster of cities within one country (e.g. "Black Forest" inside
 *  Germany) — same shape as CountryEntry (centroid + radius derived from member cities),
 *  one level down. Derived client-side from `citiesInCountry`, same pattern `countries` is
 *  already derived from `visibleCities`. */
export interface RegionEntry {
  name: string;
  country: string;
  lat: number;
  lng: number;
  count: number;
  radius: number; // metres — based on max city spread, min 25 km (a region is smaller-scale than a country)
}

export type MapHandle = {
  flyToCity: (lat: number, lng: number) => void;
  flyToRegion: (lat: number, lng: number) => void;
  flyToCountry: (lat: number, lng: number) => void;
  flyToWorld: () => void;
};

export function ExploreClient() {
  const { user, token } = useAuth();
  const toast = useToast();
  const { types, categories, byCategory } = useAttractionTypes();
  const { styles: foodStyleRecords } = useFoodStyles();
  const { styles: shopStyleRecords } = useShopStyles();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Parsed once, on first render only — the source of truth for restoring state on
  // refresh/direct load. Read via a ref rather than a hook dependency so that our own
  // router.replace() calls below (which change the URL) never re-trigger this parse.
  const initialUrlStateRef = useRef<ReturnType<typeof parseExploreUrlState> | null>(null);
  if (initialUrlStateRef.current === null) {
    initialUrlStateRef.current = parseExploreUrlState(searchParams);
  }
  const initialUrlState = initialUrlStateRef.current;

  // Data
  const [cities, setCities]                       = useState<CityEntry[]>([]);
  const [cityAttractions, setCityAttractions]     = useState<Attraction[]>([]);
  const [countryAttractions, setCountryAttractions] = useState<Attraction[]>([]);
  const [worldAttractions, setWorldAttractions]   = useState<Attraction[]>([]);
  const [worldAttractionsLoaded, setWorldAttractionsLoaded] = useState(false);
  const [citiesLoading, setCitiesLoading]         = useState(true);
  const [citiesLoadError, setCitiesLoadError]     = useState(false);
  const [citiesReloadKey, setCitiesReloadKey]     = useState(0);
  const [attractionsLoading, setAttractionsLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  // View state — 4 levels: world → country → region (optional) → city
  const [selectedCountry, setSelectedCountry]     = useState<string | null>(initialUrlState.country);
  const [selectedRegion, setSelectedRegion]       = useState<string | null>(initialUrlState.region);
  const [selectedCity, setSelectedCity]           = useState<string | null>(initialUrlState.city);
  const [selectedAttraction, setSelectedAttraction] = useState<Attraction | null>(null);
  const [editingAttraction, setEditingAttraction] = useState<Attraction | null>(null);
  const [addModalOpen, setAddModalOpen]           = useState(false);
  const [pinToAttractionCoords, setPinToAttractionCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [tripPickerOpen, setTripPickerOpen] = useState(false);
  const [attractionForTripPicker, setAttractionForTripPicker] = useState<Attraction | null>(null);
  const [sidebarOpen, setSidebarOpen]             = useState(false);
  // Phone-only: the filter sections collapse behind one "Filters" disclosure (desktop always shows them).
  const [filtersExpanded, setFiltersExpanded]     = useState(false);

  // Map vs grid view, available at every level including world view — world's grid
  // renders from worldAttractions (fetched lazily, see the effect below) rather than the
  // aggregated city/country pins the world map itself uses.
  const [viewMode, setViewMode]                   = useState<"map" | "grid">("grid");
  const [gridPage, setGridPage]                   = useState(1);
  const [gridSearchQuery, setGridSearchQuery]     = useState("");
  const [gridColumns, setGridColumns]             = useState(4);
  const gridRef = useRef<HTMLDivElement>(null);

  // Filters (only active in city view)
  const [selectedCategories, setSelectedCategories] = useState<string[]>(initialUrlState.categories);
  const [selectedTypes, setSelectedTypes]           = useState<string[]>(initialUrlState.types);
  const [selectedFoodStyles, setSelectedFoodStyles] = useState<string[]>(initialUrlState.foodStyles);
  const [selectedShopStyles, setSelectedShopStyles] = useState<string[]>(initialUrlState.shopStyles);
  const [visitedFilter, setVisitedFilter]           = useState<"all" | "visited" | "unvisited">(initialUrlState.visited);
  const [tripUsageFilter, setTripUsageFilter]       = useState<"all" | "used" | "unused">(initialUrlState.used);
  const [verifiedFilter, setVerifiedFilter]         = useState<VerifiedFilterValue>(initialUrlState.verified);
  // Default open only if a filter is already active — never hide active filter state
  // from the user, but otherwise keep the sidebar compact by default.
  const [visitedPickerOpen, setVisitedPickerOpen]   = useState(false);
  const [foodStylePickerOpen, setFoodStylePickerOpen] = useState(false);
  const [shopStylePickerOpen, setShopStylePickerOpen] = useState(false);
  const [verifiedPickerOpen, setVerifiedPickerOpen] = useState(false);

  // Measure-distance tool (available once a country is selected — see view guard below)
  const [measureMode, setMeasureMode]               = useState(false);
  const [measurePoints, setMeasurePoints]           = useState<MeasurePoint[]>([]);
  const [measureLegMode, setMeasureLegMode]         = useState<TravelMode>("walk");
  const [measureRoute, setMeasureRoute]             = useState<RouteLeg | null>(null);
  const [measureRouteLoading, setMeasureRouteLoading] = useState(false);

  // Measure-tool location search — same debounced Nominatim search + suggestions
  // pattern as NewAttractionModal's LeafletMapWidget.tsx, so pins can be placed by
  // searching a place name, not only by clicking the map.
  const [measureSearchQuery, setMeasureSearchQuery]           = useState("");
  const [measureSearchSuggestions, setMeasureSearchSuggestions] = useState<LocationSearchResult[]>([]);
  const [measureSearching, setMeasureSearching]               = useState(false);
  const measureSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const mapRef = useRef<MapHandle | null>(null);
  const visitedPickerCollapseId = useId();
  const foodStylePickerCollapseId = useId();
  const shopStylePickerCollapseId = useId();
  const verifiedPickerCollapseId = useId();

  // Fetch the route between the two selected measure points whenever either the
  // points or the travel mode change — mirrors TripDayMapWidget.tsx's leg-fetch effect.
  useEffect(() => {
    if (measurePoints.length !== 2) { setMeasureRoute(null); return; }
    const from = measurePointCoord(measurePoints[0]);
    const to   = measurePointCoord(measurePoints[1]);
    if (!from || !to) { setMeasureRoute(null); return; }

    let cancelled = false;
    setMeasureRouteLoading(true);
    fetchRouteLeg(from, to, measureLegMode)
      .then((leg) => { if (!cancelled) setMeasureRoute(leg); })
      .finally(() => { if (!cancelled) setMeasureRouteLoading(false); });
    return () => { cancelled = true; };
  }, [measurePoints, measureLegMode]);

  // Load cities on mount (re-fetches on auth change too — visitedCount/unvisitedCount
  // per city depend on who's asking). Also re-fetches on a world-view category/type/
  // food-style selection (narrows which countries/cities even show up) — only sent while
  // no country is picked yet, since `cities`/`countries` aren't read by anything once a
  // country is selected (country/city views use the separate cityAttractions/
  // countryAttractions fetches).
  useEffect(() => {
    let cancelled = false;
    setCitiesLoading(true);
    setCitiesLoadError(false);
    getCities(
      token,
      selectedCountry ? undefined : selectedCategories,
      selectedCountry ? undefined : selectedTypes,
      selectedCountry ? undefined : selectedFoodStyles
    )
      // Drop any entry without a city name or country: the sorts below call localeCompare on
      // these fields, and one nameless record would otherwise crash the whole page.
      .then((data) => {
        if (!cancelled) {
          const list = (data as { cities?: CityEntry[] }).cities ?? [];
          setCities(list.filter((c) => !!c.name && !!c.country));
        }
      })
      .catch(() => { if (!cancelled) setCitiesLoadError(true); })
      .finally(() => { if (!cancelled) setCitiesLoading(false); });
    // token flips from null to its real value once auth hydrates, re-running this effect
    // while the anonymous request may still be in flight — without this guard, whichever
    // response lands last wins even if it's the stale (anonymous) one.
    return () => { cancelled = true; };
  }, [citiesReloadKey, token, selectedCountry, selectedCategories, selectedTypes, selectedFoodStyles]);

  // Load attractions when city changes
  useEffect(() => {
    if (!selectedCity) { setCityAttractions([]); return; }
    let cancelled = false;
    setAttractionsLoading(true);
    setPageError(null);
    getAttractionsByCity(selectedCity, token)
      .then((data) => { if (!cancelled) setCityAttractions(Array.isArray(data) ? (data as Attraction[]) : []); })
      .catch(() => { if (!cancelled) setPageError("Couldn't load attractions for this city. Please try again."); })
      .finally(() => { if (!cancelled) setAttractionsLoading(false); });
    // Same stale-response guard as above — also covers quickly switching cities before the
    // previous city's request has resolved.
    return () => { cancelled = true; };
  }, [selectedCity, token]);

  // Load every attraction in the country when a country is selected but no city yet —
  // powers the country-view map's individual attraction pins (replacing the old
  // per-city pin/boundary breakdown). Skipped once a city is picked (city-scoped fetch
  // above takes over).
  //
  // A heavy country can span several 300-result pages — waiting for all of them before
  // rendering anything made Explore feel slow to open. The first page now replaces
  // countryAttractions as soon as it arrives (fast first paint); any further pages
  // stream in and append, so the map/grid keep filling in rather than the user staring
  // at a blank view until the very last page lands.
  useEffect(() => {
    if (!selectedCountry || selectedCity) { setCountryAttractions([]); return; }
    setAttractionsLoading(true);
    setPageError(null);
    let cancelled = false;
    let firstPage = true;
    getAttractionsByCountry(selectedCountry, token, (page) => {
      // Without this guard, a stale request (e.g. superseded when `token` flips from null
      // to its real value once auth hydrates, re-running this effect mid-fetch) keeps
      // streaming pages into `countryAttractions` right alongside the new request's own —
      // their page callbacks interleave, each appending to the same array, so the count
      // transiently balloons past the real total. That inflated count could make grid
      // pagination briefly report an extra page; when the stale request's very last page
      // finally lands (or the new request's first page resets the array), the count drops
      // back and gridTotalPages shrinks, clamping the user back to page 1 — "next page"
      // appearing to silently undo itself. This was a real, reproduced bug, not a guess.
      if (cancelled) return;
      const items = page as Attraction[];
      if (firstPage) {
        firstPage = false;
        setCountryAttractions(items);
        setAttractionsLoading(false); // first page is in — no need to keep the loading state up
      } else {
        setCountryAttractions((prev) => [...prev, ...items]);
      }
    })
      .catch(() => { if (!cancelled) setPageError("Couldn't load attractions for this country. Please try again."); })
      .finally(() => { if (!cancelled) setAttractionsLoading(false); });
    return () => { cancelled = true; };
  }, [selectedCountry, selectedCity, token]);

  // World-view grid needs the full, unscoped attraction list — fetched lazily (only once
  // the user actually switches to grid while at world view, not just for landing on
  // Explore) since it's the single heaviest possible fetch this page can make. Cached in
  // worldAttractionsLoaded so flipping back to map and returning to grid doesn't re-fetch;
  // category/type/foodStyle narrowing happens client-side afterwards (matchesChipFilters),
  // same as the country-view list above.
  useEffect(() => {
    // World view is "no country selected" — computed inline here rather than reading the
    // `view` derived constant below, since that's declared later in the component and this
    // effect needs to run before it would be in scope.
    const isWorldView = !selectedCountry && !selectedCity;
    // Also fetched once a category/type/foodStyle/shopStyle filter is picked at world
    // view, even while still in map mode — those filters need the real per-attraction
    // data to compute correct country/city counts (see worldCountsByCity below); without
    // this, the sidebar kept showing each country's unfiltered-by-category count (e.g.
    // "Israel (1)" from its one verified attraction) even once a category/type narrowed
    // the actual matches to zero, a contradiction between the count shown and what the
    // map/grid actually displayed.
    const hasChipFilter = selectedCategories.length > 0 || selectedTypes.length > 0 || selectedFoodStyles.length > 0 || selectedShopStyles.length > 0;
    if (!isWorldView || (viewMode !== "grid" && !hasChipFilter) || worldAttractionsLoaded) return;
    setAttractionsLoading(true);
    setPageError(null);
    let cancelled = false;
    let firstPage = true;
    // Aborted on cleanup so a superseded run (e.g. token flipping from null once auth
    // hydrates) doesn't keep its remaining pages loading alongside the new run's.
    const controller = new AbortController();
    getAllAttractions(token, (page) => {
      if (cancelled) return;
      const items = page as Attraction[];
      if (firstPage) {
        firstPage = false;
        setWorldAttractions(items);
        setAttractionsLoading(false);
      } else {
        setWorldAttractions((prev) => [...prev, ...items]);
      }
    }, controller.signal)
      .then(() => { if (!cancelled) setWorldAttractionsLoaded(true); })
      .catch(() => { if (!cancelled) setPageError("Couldn't load attractions. Please try again."); })
      .finally(() => { if (!cancelled) setAttractionsLoading(false); });
    return () => { cancelled = true; controller.abort(); };
  }, [selectedCountry, selectedCity, viewMode, worldAttractionsLoaded, token, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles]);

  // Per-city attraction counts matching the active category/type/foodStyle/shopStyle
  // chip filters (+ visited/used/verified) — computed directly from worldAttractions,
  // via the same matchesChipFilters/passesXFilter functions filteredWorldAttractions
  // uses below, rather than the server-side `cities` buckets, which only know
  // visited/used/verified and have no idea about category/type. Without this, a
  // country's sidebar count kept reflecting only the verified/visited/used filters —
  // e.g. "Israel (1)" from its one verified attraction — even once a category/type
  // filter narrowed the real matches to zero, contradicting what the map/grid actually
  // showed. null (not an empty Map) when no chip filter is active or the data hasn't
  // loaded yet, so countFor below falls back to the cheap bucket-based count.
  const hasChipFilterActive = selectedCategories.length > 0 || selectedTypes.length > 0 || selectedFoodStyles.length > 0 || selectedShopStyles.length > 0;
  const worldCountsByCity = useMemo(() => {
    if (!hasChipFilterActive || !worldAttractionsLoaded) return null;
    const map = new Map<string, number>();
    for (const a of worldAttractions) {
      if (!matchesChipFilters(a) || !passesVisitedFilter(a) || !passesTripUsageFilter(a) || !passesVerifiedFilter(a)) continue;
      const key = `${a.country}__${a.city ?? ""}`;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worldAttractions, worldAttractionsLoaded, hasChipFilterActive, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles, visitedFilter, tripUsageFilter, verifiedFilter, byCategory]);

  // Exact count of a city's attractions matching ALL currently-active visited/used/
  // verified filters at once, by summing whichever of the 8 buckets are consistent with
  // the current filter selection (a filter set to "all" doesn't constrain that digit —
  // both 0 and 1 are summed for it). Replaces the old per-dimension-only counts, which
  // could only answer "at least one attraction matches X" and broke down as soon as 2+
  // filters were active together (e.g. "Visited" + "Verified" showing the visited count,
  // ignoring verified entirely). Doesn't know about category/type — see
  // worldCountsByCity above for that.
  function combinedCount(entry: { count: number; buckets: Record<string, number> }): number {
    const vDigits = visitedFilter === "all" ? ["0", "1"] : [visitedFilter === "visited" ? "1" : "0"];
    const uDigits = tripUsageFilter === "all" ? ["0", "1"] : [tripUsageFilter === "used" ? "1" : "0"];
    const fDigits = verifiedFilter === "all" ? ["0", "1"] : [verifiedFilter === "verified" ? "1" : "0"];
    let total = 0;
    for (const v of vDigits) {
      for (const u of uDigits) {
        for (const f of fDigits) {
          total += entry.buckets[`${v}${u}${f}`] ?? 0;
        }
      }
    }
    return total;
  }

  // Cities matching every currently-active filter at once — a country/city only stays
  // listed if at least one of its attractions matches ALL of them simultaneously (e.g.
  // "Verified" + "Unvisited" hides a city whose only verified attraction is already
  // visited, even though it has other unvisited ones). Applies across the whole Explore
  // experience (world → country → city), driven by the single header picker, not just the
  // selected city's list.
  const visibleCities = useMemo(() => {
    if (worldCountsByCity) return cities.filter((c) => (worldCountsByCity.get(`${c.country}__${c.name}`) ?? 0) > 0);
    if (visitedFilter === "all" && tripUsageFilter === "all" && verifiedFilter === "all") return cities;
    return cities.filter((c) => combinedCount(c) > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cities, visitedFilter, tripUsageFilter, verifiedFilter, worldCountsByCity]);

  // The number to display for a city/country pill under whichever filter combination is
  // active — the total attraction count is misleading once filtered (e.g. showing "12"
  // under "Unvisited" when only 4 of those 12 are actually unvisited).
  function countFor(entry: { count: number; buckets: Record<string, number>; name: string; country: string }): number {
    if (worldCountsByCity) return worldCountsByCity.get(`${entry.country}__${entry.name}`) ?? 0;
    if (visitedFilter === "all" && tripUsageFilter === "all" && verifiedFilter === "all") return entry.count;
    return combinedCount(entry);
  }

  // Derive unique countries with centroid + radius
  const countries = useMemo<CountryEntry[]>(() => {
    const map = new Map<string, { count: number; latSum: number; lngSum: number; cityList: CityEntry[] }>();
    for (const city of visibleCities) {
      const cityCount = countFor(city);
      const existing = map.get(city.country);
      if (existing) {
        existing.count += cityCount;
        existing.latSum += city.lat;
        existing.lngSum += city.lng;
        existing.cityList.push(city);
      } else {
        map.set(city.country, { count: cityCount, latSum: city.lat, lngSum: city.lng, cityList: [city] });
      }
    }
    return [...map.entries()]
      .map(([name, d]) => {
        const numCities = d.cityList.length;
        const lat = d.latSum / numCities;
        const lng = d.lngSum / numCities;
        // Radius = max distance from centroid to any city × 1.4, minimum 150 km
        const maxDist = d.cityList.reduce((mx, c) => {
          const dlat = (c.lat - lat) * 111_000;
          const dlng = (c.lng - lng) * 111_000 * Math.cos((lat * Math.PI) / 180);
          return Math.max(mx, Math.sqrt(dlat * dlat + dlng * dlng));
        }, 0);
        return { name, lat, lng, count: d.count, radius: Math.max(150_000, maxDist * 1.4) };
      })
      .sort((a, b) => b.count - a.count);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleCities, visitedFilter, tripUsageFilter, verifiedFilter, worldCountsByCity]);

  // World-view totals for the same "X of Y attractions" line country view shows — Y is every
  // attraction across the fetched cities, X is what survives the active visited/trip/verified
  // filters (the per-country counts already reflect those).
  const worldAttractionTotal = useMemo(() => cities.reduce((sum, c) => sum + c.count, 0), [cities]);
  const worldAttractionShown = useMemo(() => countries.reduce((sum, c) => sum + c.count, 0), [countries]);

  // Cities scoped for the map — same cities as visibleCities, but with `count` overridden
  // to the exact count matching the active filter combination (countFor), not each city's
  // raw unfiltered total. Without this, map pins/cluster totals kept showing the raw count
  // even while "Verified"/"Visited"/etc. narrowed which cities were shown at all.
  const mapCities = useMemo(
    () => visibleCities.map((c) => ({ ...c, count: countFor(c) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleCities, visitedFilter, tripUsageFilter, verifiedFilter, worldCountsByCity]
  );

  const citiesInCountry = useMemo(
    () =>
      selectedCountry
        ? visibleCities
            .filter((c) => c.country === selectedCountry)
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        : [],
    [visibleCities, selectedCountry]
  );

  // Regions derived from citiesInCountry — same centroid/radius aggregation `countries`
  // already does from `visibleCities`, just one level down (grouping by region instead of
  // by country). A country with no regioned cities produces an empty array here, so the
  // "Regions" section simply never renders — no extra branching needed to "know" a country
  // has no regions (see Design Brief).
  const regionsInCountry = useMemo(() => {
    if (!selectedCountry) return [];
    const map = new Map<string, { count: number; latSum: number; lngSum: number; cityList: CityEntry[] }>();
    for (const city of citiesInCountry) {
      if (!city.region) continue;
      const cityCount = countFor(city);
      const existing = map.get(city.region);
      if (existing) {
        existing.count += cityCount;
        existing.latSum += city.lat;
        existing.lngSum += city.lng;
        existing.cityList.push(city);
      } else {
        map.set(city.region, { count: cityCount, latSum: city.lat, lngSum: city.lng, cityList: [city] });
      }
    }
    return [...map.entries()]
      .map(([name, d]): RegionEntry => {
        const numCities = d.cityList.length;
        const lat = d.latSum / numCities;
        const lng = d.lngSum / numCities;
        const maxDist = d.cityList.reduce((mx, c) => {
          const dlat = (c.lat - lat) * 111_000;
          const dlng = (c.lng - lng) * 111_000 * Math.cos((lat * Math.PI) / 180);
          return Math.max(mx, Math.sqrt(dlat * dlat + dlng * dlng));
        }, 0);
        return { name, country: selectedCountry, lat, lng, count: d.count, radius: Math.max(25_000, maxDist * 1.4) };
      })
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [citiesInCountry, selectedCountry, visitedFilter, tripUsageFilter, verifiedFilter, worldCountsByCity]);

  // Standalone cities at the country level — cities with no region only. A region's own
  // cities are reached by drilling into the region first, not also listed flat here.
  const unregionedCitiesInCountry = useMemo(
    () => citiesInCountry.filter((c) => !c.region),
    [citiesInCountry]
  );

  // Cities within the currently selected region, reusing the same shape/sort as
  // citiesInCountry — this is what the region-view sidebar/map scope down to.
  const citiesInRegion = useMemo(
    () =>
      selectedRegion
        ? citiesInCountry.filter((c) => c.region === selectedRegion)
        : [],
    [citiesInCountry, selectedRegion]
  );

  function passesVisitedFilter(a: Attraction): boolean {
    return visitedFilter === "all" || (visitedFilter === "visited" ? !!a.isVisited : !a.isVisited);
  }

  function passesTripUsageFilter(a: Attraction): boolean {
    const used = !!a.usedInTripNames && a.usedInTripNames.length > 0;
    return tripUsageFilter === "all" || (tripUsageFilter === "used" ? used : !used);
  }

  function passesVerifiedFilter(a: Attraction): boolean {
    return matchesVerifiedFilter(a.verified, verifiedFilter);
  }

  // Shared by both city- and country-scoped attraction lists: does this attraction match
  // the currently selected category/type chips? (Visited/trip-usage status is checked
  // separately via passesVisitedFilter/passesTripUsageFilter — independent filters
  // combined by each caller.)
  function matchesChipFilters(a: Attraction): boolean {
    const typeNames = a.types ?? [];
    const passCategory =
      selectedCategories.length === 0 ||
      typeNames.some((t) => {
        const cat = Object.entries(byCategory).find(([, ts]) =>
          ts.some((tp) => tp.name === t)
        )?.[0];
        return cat && selectedCategories.includes(cat);
      });
    const passType =
      selectedTypes.length === 0 || typeNames.some((t) => selectedTypes.includes(t));
    const passFoodStyle =
      selectedFoodStyles.length === 0 ||
      (a.foodStyles ?? []).some((fs) => selectedFoodStyles.includes(fs));
    const passShopStyle =
      selectedShopStyles.length === 0 ||
      (a.shopStyles ?? []).some((ss) => selectedShopStyles.includes(ss));
    return passCategory && passType && passFoodStyle && passShopStyle;
  }

  // Client-side filtering of city attractions
  const filteredAttractions = useMemo(() => {
    return cityAttractions.filter((a) => matchesChipFilters(a) && passesVisitedFilter(a) && passesTripUsageFilter(a) && passesVerifiedFilter(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityAttractions, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles, visitedFilter, tripUsageFilter, verifiedFilter, byCategory]);

  // Country-view attraction pins — same category/type + visited/trip-usage/verified
  // filtering as city view, so selecting a type in country view narrows the map pins too,
  // not just a list.
  const filteredCountryAttractions = useMemo(() => {
    return countryAttractions.filter((a) => matchesChipFilters(a) && passesVisitedFilter(a) && passesTripUsageFilter(a) && passesVerifiedFilter(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countryAttractions, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles, visitedFilter, tripUsageFilter, verifiedFilter, byCategory]);

  // World-view grid — same client-side chip filtering as the city/country lists, applied
  // to the lazily-fetched worldAttractions (empty/stale until that fetch resolves).
  const filteredWorldAttractions = useMemo(() => {
    return worldAttractions.filter((a) => matchesChipFilters(a) && passesVisitedFilter(a) && passesTripUsageFilter(a) && passesVerifiedFilter(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worldAttractions, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles, visitedFilter, tripUsageFilter, verifiedFilter, byCategory]);

  // Region-view attraction pins — countryAttractions already covers the whole country (see
  // the fetch effect above, which only checks "country selected, no city yet" — region
  // doesn't change that condition), narrowed further to just this region's attractions.
  const filteredRegionAttractions = useMemo(() => {
    if (!selectedRegion) return [];
    return filteredCountryAttractions.filter((a) => a.region === selectedRegion);
  }, [filteredCountryAttractions, selectedRegion]);

  // City/region pill counts, keyed by name — derived from the SAME already-filtered
  // attraction lists the header total and grid/map already use (matchesChipFilters +
  // visited/tripUsage/verified), unlike the `cities` aggregate's buckets (countFor),
  // which only cover visited/usedInTrip/verified and have no category/type/foodStyle
  // dimension. Only meaningful once countryAttractions has actually loaded — see
  // cityCountFor/regionCountFor below, which fall back to the bucket estimate until then.
  const cityAttractionCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of filteredCountryAttractions) {
      if (!a.city) continue;
      map.set(a.city, (map.get(a.city) ?? 0) + 1);
    }
    return map;
  }, [filteredCountryAttractions]);

  const regionAttractionCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of filteredCountryAttractions) {
      if (!a.region) continue;
      map.set(a.region, (map.get(a.region) ?? 0) + 1);
    }
    return map;
  }, [filteredCountryAttractions]);

  const cityAttractionCountsInRegion = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of filteredRegionAttractions) {
      if (!a.city) continue;
      map.set(a.city, (map.get(a.city) ?? 0) + 1);
    }
    return map;
  }, [filteredRegionAttractions]);

  // Country/region-view pill count — accurate once countryAttractions has loaded (honors
  // every active filter, including category/type/foodStyle); the bucket-based `countFor`
  // estimate is used only as a fast-first-paint fallback before that fetch completes.
  function cityCountFor(city: CityEntry): number {
    return countryAttractions.length > 0 ? cityAttractionCounts.get(city.name) ?? 0 : countFor(city);
  }

  function regionCountFor(region: RegionEntry): number {
    // region.count is already a bucket-summed estimate (see regionsInCountry) — reused
    // as-is for the same fast-first-paint fallback the city/country pills also use.
    return countryAttractions.length > 0 ? regionAttractionCounts.get(region.name) ?? 0 : region.count;
  }

  function cityCountForInRegion(city: CityEntry): number {
    return countryAttractions.length > 0 ? cityAttractionCountsInRegion.get(city.name) ?? 0 : countFor(city);
  }

  // Grid view renders from the exact same filtered list the map's pins already use —
  // no separate fetch, no separate filter logic. Page size is however many cards
  // actually fit per row (measured) × a fixed number of rows, not a flat constant —
  // otherwise a wide viewport fits far more than one page's worth per row and paginates
  // after showing only a sliver of unused space. Floored at EXPLORE_GRID_MIN_PAGE_SIZE so
  // a narrow viewport (few columns) doesn't paginate after only a handful of cards.
  const gridAttractionsBeforeSearch = selectedCity
    ? filteredAttractions
    : selectedRegion ? filteredRegionAttractions
    : selectedCountry ? filteredCountryAttractions
    : filteredWorldAttractions;
  // Free-text search within the grid — narrows whatever the chip filters already scoped
  // to, by name. Client-side only (the list is already fetched/filtered down to a
  // country/region/city at most, never the whole world), no debounce needed.
  const gridAttractions = gridSearchQuery.trim()
    ? gridAttractionsBeforeSearch.filter((a) => a.name.toLowerCase().includes(gridSearchQuery.trim().toLowerCase()))
    : gridAttractionsBeforeSearch;
  const gridPageSize = Math.max(EXPLORE_GRID_MIN_PAGE_SIZE, gridColumns * EXPLORE_GRID_ROWS_PER_PAGE);
  const gridTotalPages = Math.max(1, Math.ceil(gridAttractions.length / gridPageSize));
  const paginatedGridAttractions = gridAttractions.slice(
    (gridPage - 1) * gridPageSize, gridPage * gridPageSize
  );

  // Recompute how many columns the grid's own measured width actually fits, matching
  // the CSS `repeat(auto-fill, minmax(...))` math exactly (see EXPLORE_GRID_CARD_MIN_WIDTH_PX/
  // EXPLORE_GRID_GAP_PX doc comment) — re-measures on resize/browser-zoom via ResizeObserver.
  //
  // Changing the column count changes gridPageSize, which means "page 3" no longer refers
  // to the same slice of the list — keeping the same page NUMBER after a resize silently
  // jumps to a different (often already-seen) set of items, which is exactly what looked
  // like "the same attractions keep showing up" when zooming in/out mid-browse. Instead,
  // preserve the READING POSITION: recompute which page now contains the first item that
  // was visible before the resize, using the previous page size (tracked in a ref so the
  // ResizeObserver callback always compares against the size that was actually in effect,
  // not a stale closure value).
  const prevGridPageSizeRef = useRef(gridPageSize);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const compute = () => {
      // Use the border-box width (getBoundingClientRect), not el.clientWidth: .gridArea
      // has overflow-y: auto, so clientWidth shrinks whenever ITS OWN vertical scrollbar
      // is showing — and different pages have different content heights (a full page vs.
      // a short last page), so paginating alone can toggle the scrollbar and shrink/grow
      // clientWidth with no real viewport resize. That falsely re-triggered this effect's
      // "preserve reading position" recompute using the just-navigated page as the old
      // anchor, snapping the page back down — reproduced as "stuck on page 2, can't reach
      // page 3" (classic scrollbars only; not reproducible with overlay scrollbars, which
      // is why this didn't show up in headless-browser testing). getBoundingClientRect().width
      // is the element's own box size and isn't affected by its own scrollbar.
      //
      // .gridArea has 20px horizontal padding on each side (see .gridArea in
      // ExploreClient.module.css) — subtract it so column math matches the actual
      // track width available to .grid, not the padded container's own width.
      const width = el.getBoundingClientRect().width - 40;
      const cols = Math.max(1, Math.floor(
        (width + EXPLORE_GRID_GAP_PX) / (EXPLORE_GRID_CARD_MIN_WIDTH_PX + EXPLORE_GRID_GAP_PX)
      ));
      const newPageSize = Math.max(EXPLORE_GRID_MIN_PAGE_SIZE, cols * EXPLORE_GRID_ROWS_PER_PAGE);
      const oldPageSize = prevGridPageSizeRef.current;
      if (newPageSize !== oldPageSize) {
        setGridPage((prevPage) => Math.floor(((prevPage - 1) * oldPageSize) / newPageSize) + 1);
        prevGridPageSizeRef.current = newPageSize;
      }
      setGridColumns(cols);
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(el);
    return () => observer.disconnect();
    // Only `viewMode` matters here — the grid container only exists in the DOM while
    // viewMode === "grid" (see the ref-attaching JSX below); `view` isn't referenced
    // to avoid depending on a value declared later in this component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  // Reset to page 1 whenever the underlying filtered set changes shape, so the user
  // never lands on a stale, now-out-of-range page after narrowing a filter.
  useEffect(() => { setGridPage(1); }, [selectedCountry, selectedRegion, selectedCity, selectedCategories, selectedTypes, visitedFilter, tripUsageFilter, verifiedFilter, gridSearchQuery]);

  // Grid search is scoped to whichever country/region/city is currently selected (same as
  // the chip filters it layers on top of) — clear it when that scope changes so a query
  // typed in one city doesn't silently keep narrowing an unrelated one.
  useEffect(() => { setGridSearchQuery(""); }, [selectedCountry, selectedRegion, selectedCity]);

  // Keep the URL in sync with the selected country/city and active filters, so refreshing
  // or loading this URL directly restores the exact same view. router.replace (not push)
  // so every filter tweak doesn't spam browser history; the default "world view, no
  // filters" state produces no query string at all.
  useEffect(() => {
    const qs = buildExploreSearchParams({
      country: selectedCountry,
      region: selectedRegion,
      city: selectedCity,
      categories: selectedCategories,
      types: selectedTypes,
      foodStyles: selectedFoodStyles,
      shopStyles: selectedShopStyles,
      visited: visitedFilter,
      used: tripUsageFilter,
      verified: verifiedFilter,
    }).toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [selectedCountry, selectedRegion, selectedCity, selectedCategories, selectedTypes, selectedFoodStyles, selectedShopStyles, visitedFilter, tripUsageFilter, verifiedFilter, pathname, router]);

  // Safety clamp for cases the position-preserving resize logic above doesn't cover
  // (e.g. the filtered item count itself shrinks) — never a no-op relative to it since
  // a position-preserved page number is always within the new total already.
  useEffect(() => { setGridPage((p) => Math.min(p, gridTotalPages)); }, [gridTotalPages]);

  // Attractions matching only the visited/trip-usage filters, scoped to whichever level
  // is currently selected (country-wide once a country is picked, narrowed to the city
  // once one is picked) — the base set for computing which category/type chips are worth
  // showing, so e.g. "Unvisited" doesn't leave a category chip visible that would produce
  // zero results if also selected (every match already visited).
  const chipScopedAttractions = useMemo(() => {
    const pool = selectedCity
      ? cityAttractions
      : selectedRegion ? countryAttractions.filter((a) => a.region === selectedRegion) : countryAttractions;
    return pool.filter((a) => passesVisitedFilter(a) && passesTripUsageFilter(a) && passesVerifiedFilter(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity, selectedRegion, cityAttractions, countryAttractions, visitedFilter, tripUsageFilter, verifiedFilter]);

  // Categories present in the current scope (honoring the visited filter)
  const availableCategories = useMemo(() => {
    const typeNamesInScope = new Set(chipScopedAttractions.flatMap((a) => a.types ?? []));
    return categories.filter((cat) =>
      (byCategory[cat] ?? []).some((t) => typeNamesInScope.has(t.name))
    );
  }, [categories, byCategory, chipScopedAttractions]);

  // Types present in the current scope (honoring the visited filter), filtered by selected categories
  const availableTypes = useMemo(() => {
    const typeNamesInScope = new Set(chipScopedAttractions.flatMap((a) => a.types ?? []));
    return types.filter((t) => {
      const inScope = typeNamesInScope.has(t.name);
      const inCategory =
        selectedCategories.length === 0 ||
        selectedCategories.some((cat) =>
          (byCategory[cat] ?? []).some((bt) => bt.name === t.name)
        );
      return inScope && inCategory;
    });
  }, [types, byCategory, chipScopedAttractions, selectedCategories]);

  // World-view attractions matching only the visited/trip-usage/verified filters — the
  // world-view counterpart of chipScopedAttractions above, once worldAttractions has
  // actually loaded (see the lazy fetch effect). Empty array (not worldAttractions itself)
  // is the right "not loaded yet" value here: it falls back to the unscoped global lists
  // below exactly like the genuinely-empty case would, rather than needing a separate
  // "loaded?" branch in every list that reads it.
  const worldChipScopedAttractions = useMemo(() => {
    if (!worldAttractionsLoaded) return [];
    return worldAttractions.filter((a) => passesVisitedFilter(a) && passesTripUsageFilter(a) && passesVerifiedFilter(a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worldAttractions, worldAttractionsLoaded, visitedFilter, tripUsageFilter, verifiedFilter]);

  // World-view equivalent of availableCategories — only meaningful once worldAttractions has
  // loaded (otherwise falls back to the full global list, same as before this existed): a
  // category/verified combination with zero real matches (e.g. "Accommodation" + "Not
  // verified" when every accommodation happens to be verified) should disappear from the
  // chip list instead of staying selectable and always producing an empty grid.
  const worldAvailableCategories = useMemo(() => {
    if (worldChipScopedAttractions.length === 0) return categories;
    const typeNamesInScope = new Set(worldChipScopedAttractions.flatMap((a) => a.types ?? []));
    return categories.filter((cat) => (byCategory[cat] ?? []).some((t) => typeNamesInScope.has(t.name)));
  }, [categories, byCategory, worldChipScopedAttractions]);

  // World-view equivalent of availableTypes — scoped by worldChipScopedAttractions once
  // loaded, same "inCategory" narrowing as before otherwise (global `types` list, minus the
  // "inScope" check that needs real attractions).
  const worldViewTypes = useMemo(() => {
    if (worldChipScopedAttractions.length === 0) {
      return types.filter((t) =>
        selectedCategories.length === 0 ||
        selectedCategories.some((cat) => (byCategory[cat] ?? []).some((bt) => bt.name === t.name))
      );
    }
    const typeNamesInScope = new Set(worldChipScopedAttractions.flatMap((a) => a.types ?? []));
    return types.filter((t) => {
      const inScope = typeNamesInScope.has(t.name);
      const inCategory =
        selectedCategories.length === 0 ||
        selectedCategories.some((cat) => (byCategory[cat] ?? []).some((bt) => bt.name === t.name));
      return inScope && inCategory;
    });
  }, [types, byCategory, selectedCategories, worldChipScopedAttractions]);

  // Food styles are only a meaningful filter dimension once "Dining" is one of the
  // selected categories — otherwise there's nothing dining-specific in scope to filter by.
  const isDiningSelected = selectedCategories.some((c) => c.trim().toLowerCase() === "dining");
  const availableFoodStyles = useMemo(() => {
    if (!isDiningSelected) return [];
    const namesInScope = new Set(chipScopedAttractions.flatMap((a) => a.foodStyles ?? []));
    return [...namesInScope].sort((a, b) => a.localeCompare(b));
  }, [isDiningSelected, chipScopedAttractions]);

  // World-view equivalent of availableFoodStyles — scoped by worldChipScopedAttractions
  // once loaded, same "Dining selected" gate otherwise (global food style list).
  const worldViewFoodStyles = useMemo(() => {
    if (!isDiningSelected) return [];
    if (worldChipScopedAttractions.length === 0) {
      return foodStyleRecords.map((fs) => fs.name).sort((a, b) => a.localeCompare(b));
    }
    const namesInScope = new Set(worldChipScopedAttractions.flatMap((a) => a.foodStyles ?? []));
    return [...namesInScope].sort((a, b) => a.localeCompare(b));
  }, [isDiningSelected, foodStyleRecords, worldChipScopedAttractions]);

  // Shop styles are only a meaningful filter dimension once "Shopping" is one of the
  // selected categories — same gating as isDiningSelected/availableFoodStyles above.
  const isShoppingSelected = selectedCategories.some((c) => c.trim().toLowerCase() === "shopping");
  const availableShopStyles = useMemo(() => {
    if (!isShoppingSelected) return [];
    const namesInScope = new Set(chipScopedAttractions.flatMap((a) => a.shopStyles ?? []));
    return [...namesInScope].sort((a, b) => a.localeCompare(b));
  }, [isShoppingSelected, chipScopedAttractions]);

  // World-view equivalent of availableShopStyles — scoped by worldChipScopedAttractions
  // once loaded, same "Shopping selected" gate otherwise (global shop style list).
  const worldViewShopStyles = useMemo(() => {
    if (!isShoppingSelected) return [];
    if (worldChipScopedAttractions.length === 0) {
      return shopStyleRecords.map((ss) => ss.name).sort((a, b) => a.localeCompare(b));
    }
    const namesInScope = new Set(worldChipScopedAttractions.flatMap((a) => a.shopStyles ?? []));
    return [...namesInScope].sort((a, b) => a.localeCompare(b));
  }, [isShoppingSelected, shopStyleRecords, worldChipScopedAttractions]);

  const hasActiveFilters = selectedCategories.length > 0 || selectedTypes.length > 0 || selectedFoodStyles.length > 0 || selectedShopStyles.length > 0 || visitedFilter !== "all" || tripUsageFilter !== "all" || verifiedFilter !== "all";
  const activeFilterCount = selectedCategories.length + selectedTypes.length + selectedFoodStyles.length + selectedShopStyles.length + (visitedFilter !== "all" ? 1 : 0) + (tripUsageFilter !== "all" ? 1 : 0) + (verifiedFilter !== "all" ? 1 : 0);
  // Shared by every "Clear filters" control, including the empty-state recovery buttons.
  const clearAllFilters = () => {
    setSelectedCategories([]);
    setSelectedTypes([]);
    setSelectedFoodStyles([]);
    setSelectedShopStyles([]);
    setVisitedFilter("all");
    setTripUsageFilter("all");
    setVerifiedFilter("all");
  };

  // Note: visitedFilter is deliberately NOT reset by any of these — it's a page-level
  // filter (applies to which countries/cities are even listed, via visibleCities), not a
  // per-city one, so navigating world → country → city → back must preserve the user's
  // choice. Only selectedCategories/selectedTypes are city-specific and reset on navigation.
  const handleCountrySelect = useCallback(
    (country: CountryEntry) => {
      setSelectedCountry(country.name);
      setSelectedRegion(null);
      setSelectedCity(null);
      setCityAttractions([]);
      // Unlike region/city selection below, category/type/foodStyle are deliberately KEPT
      // here: world view now supports picking a category before ever choosing a country
      // (narrows which countries/cities even show up), so clearing it the moment a country
      // is picked would throw away a selection the user just made on purpose, right as they
      // act on it.
      setSidebarOpen(false);
      mapRef.current?.flyToCountry(country.lat, country.lng);
    },
    []
  );

  const handleRegionSelect = useCallback((region: RegionEntry) => {
    setSelectedRegion(region.name);
    setSelectedCity(null);
    setCityAttractions([]);
    // Category/type/foodStyle/shopStyle are deliberately KEPT here — same reasoning as
    // handleCountrySelect above: narrowing from country into a region is still just
    // narrowing, not a reason to throw away a filter the user already set.
    setSidebarOpen(false);
    mapRef.current?.flyToRegion(region.lat, region.lng);
  }, []);

  const handleCitySelect = useCallback((city: CityEntry) => {
    setSelectedCity(city.name);
    // Category/type/foodStyle/shopStyle are deliberately KEPT here — same reasoning as
    // handleCountrySelect above: narrowing from country/region into a city is still just
    // narrowing, not a reason to throw away a filter the user already set.
    setSidebarOpen(false);
    mapRef.current?.flyToCity(city.lat, city.lng);
  }, []);

  // From city view: back goes to the region if this city was reached via one, otherwise
  // straight to the country — the back-button chain must always land where the user
  // actually came from (see Design Brief).
  const handleBackFromCity = useCallback(() => {
    setSelectedCity(null);
    setCityAttractions([]);
    setSelectedCategories([]);
    setSelectedTypes([]);
    setSelectedFoodStyles([]);
    setSelectedShopStyles([]);
    if (selectedRegion) {
      const region = regionsInCountry.find((r) => r.name === selectedRegion);
      if (region) mapRef.current?.flyToRegion(region.lat, region.lng);
    } else {
      const country = countries.find((c) => c.name === selectedCountry);
      if (country) mapRef.current?.flyToCountry(country.lat, country.lng);
    }
  }, [countries, regionsInCountry, selectedCountry, selectedRegion]);

  const handleBackFromRegion = useCallback(() => {
    setSelectedRegion(null);
    setSelectedCategories([]);
    setSelectedTypes([]);
    setSelectedFoodStyles([]);
    setSelectedShopStyles([]);
    const country = countries.find((c) => c.name === selectedCountry);
    if (country) mapRef.current?.flyToCountry(country.lat, country.lng);
  }, [countries, selectedCountry]);

  const handleBackToWorld = useCallback(() => {
    setSelectedCountry(null);
    setSelectedRegion(null);
    setSelectedCity(null);
    setCityAttractions([]);
    setSelectedCategories([]);
    setSelectedTypes([]);
    setSelectedFoodStyles([]);
    setSelectedShopStyles([]);
    mapRef.current?.flyToWorld();
  }, []);

  // Dropping a category also drops any selected types that belong to it — a type chip
  // left selected under a removed category would otherwise keep filtering silently.
  function handleCategoriesChange(next: string[]) {
    const removed = selectedCategories.filter((c) => !next.includes(c));
    setSelectedCategories(next);
    if (removed.length > 0) {
      setSelectedTypes((prev) =>
        prev.filter((t) => {
          const parentCat = Object.entries(byCategory).find(([, ts]) =>
            ts.some((tp) => tp.name === t)
          )?.[0];
          return !parentCat || !removed.includes(parentCat);
        })
      );
      // Food style selections are meaningless once "Dining" is no longer selected.
      if (removed.some((c) => c.trim().toLowerCase() === "dining")) {
        setSelectedFoodStyles([]);
      }
      // Shop style selections are meaningless once "Shopping" is no longer selected.
      if (removed.some((c) => c.trim().toLowerCase() === "shopping")) {
        setSelectedShopStyles([]);
      }
    }
  }

  async function handleAddSave(data: AttractionFormData) {
    if (!token) return;
    let newAttraction: Attraction;
    setPageError(null);
    try {
      newAttraction = (await createAttraction(token, data)) as Attraction;
    } catch {
      setPageError("Couldn't save the attraction. Please try again.");
      return;
    }
    setAddModalOpen(false);
    if (selectedCity && newAttraction.city === selectedCity) {
      setCityAttractions((prev) => [...prev, newAttraction]);
    }
    // Country view's grid/map render from this separate array — without also appending
    // here, a brand-new attraction never shows up in country view (or the world-view map,
    // which falls back to it) until a full page reload.
    if (selectedCountry && newAttraction.country === selectedCountry) {
      setCountryAttractions((prev) => [...prev, newAttraction]);
    }
    // World grid renders from this separate array too (see worldAttractions effect) —
    // append here the same way, so a brand-new attraction shows up immediately instead of
    // only after the next full worldAttractions re-fetch (which never happens once loaded).
    setWorldAttractions((prev) => (worldAttractionsLoaded ? [...prev, newAttraction] : prev));
    // The world-view city/country list (names + per-city counts) is a separate fetch
    // (getCities) — a brand-new attraction always changes at least one city's count (or
    // adds a new city/country pin entirely), so always refresh it.
    setCitiesReloadKey((k) => k + 1);
    if (newAttraction.parentAttractionId) {
      const parentId = newAttraction.parentAttractionId;
      getAttraction(parentId, token)
        .then((fresh) => {
          const freshParent = fresh as Attraction;
          setCityAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
          setCountryAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
          setWorldAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
        })
        .catch(() => {});
    }
  }

  async function handleEditSave(data: AttractionFormData) {
    if (!token || !editingAttraction) return;
    const id = editingAttraction._id;
    setPageError(null);
    let updated: Attraction;
    try {
      updated = (await updateAttraction(id, token, data)) as Attraction;
    } catch {
      setPageError("Couldn't update the attraction. Please try again.");
      return;
    }
    setEditingAttraction(null);
    // Drop back into the read-only detail card for the attraction just edited, instead of
    // leaving the user staring at the grid after the edit modal closes.
    setSelectedAttraction(updated);

    // City/country view arrays are scoped by a filter (selectedCity/selectedCountry) —
    // an in-place map alone leaves a stale entry behind when the edit moves the
    // attraction out of the view it was edited from (e.g. changing its city). Drop it
    // from a scoped array it no longer matches, update it in place otherwise.
    setCityAttractions((prev) =>
      selectedCity && updated.city !== selectedCity
        ? prev.filter((a) => a._id !== updated._id)
        : prev.map((a) => (a._id === updated._id ? updated : a))
    );
    setCountryAttractions((prev) =>
      selectedCountry && updated.country !== selectedCountry
        ? prev.filter((a) => a._id !== updated._id)
        : prev.map((a) => (a._id === updated._id ? updated : a))
    );
    // worldAttractions is unscoped (every attraction, any city/country) — unlike the two
    // arrays above, an edit never needs to drop a row from it, only patch it in place.
    setWorldAttractions((prev) => prev.map((a) => (a._id === updated._id ? updated : a)));

    // The world-view city/country list (names + per-city counts) is a separate fetch
    // (getCities) that an in-place array update can't keep in sync — re-fetch it
    // whenever the edit could have changed which city/country an attraction counts
    // toward (a city gaining/losing an attraction, or a brand-new city appearing).
    if (updated.city !== editingAttraction.city || updated.country !== editingAttraction.country) {
      setCitiesReloadKey((k) => k + 1);
    }

    // Setting/clearing/changing a parent link bumps that parent's childAttractionCount,
    // but the parent's own card (if already loaded in one of these lists) still holds its
    // stale count — the update above only refreshed the edited attraction itself. Refetch
    // whichever parent(s) actually changed and patch them into any list that has them.
    if (updated.parentAttractionId !== editingAttraction.parentAttractionId) {
      const affectedParentIds = [editingAttraction.parentAttractionId, updated.parentAttractionId]
        .filter((pid): pid is string => !!pid);
      for (const parentId of affectedParentIds) {
        getAttraction(parentId, token)
          .then((fresh) => {
            const freshParent = fresh as Attraction;
            setCityAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
            setCountryAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
            setWorldAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
          })
          .catch(() => {});
      }
    }

    // The reverse direction of the parent-link patch above: a child's own card carries its
    // parent's name/photo baked in at fetch time (parentAttractionName/
    // parentAttractionPhotoUrl, see formatAttraction) so it can render "Part of {name}"
    // without a lookup. Renaming or re-photographing the parent here leaves any of its
    // children already loaded in these lists showing that stale baked-in value — patch them
    // in place rather than a full refetch, since the new name/photo are already in `updated`.
    if (updated.name !== editingAttraction.name || updated.photoUrl !== editingAttraction.photoUrl) {
      const patchChildren = (list: Attraction[]) =>
        list.map((a) =>
          a.parentAttractionId === updated._id
            ? { ...a, parentAttractionName: updated.name, parentAttractionPhotoUrl: updated.photoUrl }
            : a
        );
      setCityAttractions(patchChildren);
      setCountryAttractions(patchChildren);
      setWorldAttractions(patchChildren);
    }

    toast.success("Attraction updated");
  }

  // Permanently deletes the shared Attraction document (owner-only, enforced server-side) —
  // distinct from removing it from a trip's itinerary. Blocked server-side (409) if the
  // attraction still has nested child attractions; surfaces that message directly since
  // it tells the user exactly what to do next.
  async function handleDeleteAttraction(attraction: Attraction) {
    if (!token) return;
    if (!window.confirm(`Delete "${attraction.name}" permanently? This removes it everywhere, including any trips that reference it. This cannot be undone.`)) {
      return;
    }
    try {
      await deleteAttraction(attraction._id, token);
    } catch (err) {
      const message = err instanceof ApiError && typeof err.body === "object" && err.body && "error" in err.body
        ? String((err.body as { error: unknown }).error)
        : "Couldn't delete the attraction. Please try again.";
      toast.error(message);
      return;
    }
    setSelectedAttraction(null);
    setCityAttractions((prev) => prev.filter((a) => a._id !== attraction._id));
    setCountryAttractions((prev) => prev.filter((a) => a._id !== attraction._id));
    setWorldAttractions((prev) => prev.filter((a) => a._id !== attraction._id));
    removeFromCityCount(attraction);
    if (attraction.parentAttractionId) {
      const parentId = attraction.parentAttractionId;
      getAttraction(parentId, token)
        .then((fresh) => {
          const freshParent = fresh as Attraction;
          setCityAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
          setCountryAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
          setWorldAttractions((prev) => prev.map((a) => (a._id === freshParent._id ? freshParent : a)));
        })
        .catch(() => {});
    }
    toast.success("Attraction deleted");
  }

  // Every attraction that linked to this now-deleted brand carries its brandId/brandName
  // baked in from fetch time — the server already unlinked them (see DELETE /api/brands/
  // [id]), but these local lists won't know until patched, leaving the Store badge/button
  // stuck pointing at a brand that no longer exists until a full refetch.
  function handleBrandDeleted(brandId: string) {
    const clearBrand = (list: Attraction[]) =>
      list.map((a) => (a.brandId === brandId ? { ...a, brandId: null, brandName: undefined } : a));
    setCityAttractions(clearBrand);
    setCountryAttractions(clearBrand);
    setWorldAttractions(clearBrand);
    setSelectedAttraction((prev) => (prev && prev.brandId === brandId ? { ...prev, brandId: null, brandName: undefined } : prev));
  }

  function isUsedInTrip(a: Attraction): boolean {
    return !!a.usedInTripNames && a.usedInTripNames.length > 0;
  }

  function bucketKeyFor(a: Attraction, override: Partial<{ visited: boolean; used: boolean; verified: boolean }>): string {
    const v = override.visited ?? !!a.isVisited;
    const u = override.used ?? isUsedInTrip(a);
    const f = override.verified ?? !!a.verified;
    return `${v ? 1 : 0}${u ? 1 : 0}${f ? 1 : 0}`;
  }

  // Keeps the separate `cities` aggregate (the visited×usedInTrip×verified bucket matrix,
  // used to filter/count which countries/cities are even listed) in sync with a toggle —
  // without this, it stays stale until the next full page load, so e.g. the last unvisited
  // attraction in a city gets marked visited but the city keeps appearing under "Unvisited".
  function shiftCityBucket(cityName: string | undefined, country: string, oldKey: string, newKey: string) {
    if (!cityName || oldKey === newKey) return;
    setCities((prev) =>
      prev.map((c) => {
        if (c.name !== cityName || c.country !== country) return c;
        const buckets = { ...c.buckets };
        buckets[oldKey] = Math.max(0, (buckets[oldKey] ?? 0) - 1);
        buckets[newKey] = (buckets[newKey] ?? 0) + 1;
        return { ...c, buckets };
      })
    );
  }

  // Same aggregate `cities` state shiftCityBucket above keeps in sync for a visited toggle —
  // a deletion needs the same treatment (total `count` down by one, plus its own bucket),
  // or the sidebar's city/country counts stay stale (one too high) until the next full
  // page load, same bug class as the visited-toggle fix above was written to avoid.
  function removeFromCityCount(attraction: Attraction) {
    if (!attraction.city) return;
    const key = bucketKeyFor(attraction, {});
    setCities((prev) =>
      prev.map((c) => {
        if (c.name !== attraction.city || c.country !== attraction.country) return c;
        const buckets = { ...c.buckets };
        buckets[key] = Math.max(0, (buckets[key] ?? 0) - 1);
        return { ...c, count: Math.max(0, c.count - 1), buckets };
      })
    );
  }

  // "Visited" is a per-user fact about the shared attraction document — flip it on
  // every row sharing the same real attraction id, plus the open detail modal if it's
  // currently showing this attraction, with an optimistic update + rollback on failure.
  async function handleToggleVisited(attraction: Attraction) {
    if (!token || !attraction.attractionId) return;
    const realId = attraction.attractionId;
    const next = !attraction.isVisited;
    const oldKey = bucketKeyFor(attraction, {});
    const newKey = bucketKeyFor(attraction, { visited: next });

    setCityAttractions((prev) =>
      prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: next } : a)
    );
    // Country view renders from this separate array — without this, toggling visited
    // while a visited/unvisited filter is active at the country level leaves the map
    // pin showing (or hiding) stale data until a full re-fetch.
    setCountryAttractions((prev) =>
      prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: next } : a)
    );
    setWorldAttractions((prev) =>
      prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: next } : a)
    );
    setSelectedAttraction((prev) =>
      prev && (prev.attractionId ?? prev._id) === realId ? { ...prev, isVisited: next } : prev
    );
    shiftCityBucket(attraction.city, attraction.country, oldKey, newKey);

    try {
      if (next) await markAttractionVisited(realId, token);
      else await unmarkAttractionVisited(realId, token);
    } catch {
      setCityAttractions((prev) =>
        prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: !next } : a)
      );
      setCountryAttractions((prev) =>
        prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: !next } : a)
      );
      setWorldAttractions((prev) =>
        prev.map((a) => (a.attractionId ?? a._id) === realId ? { ...a, isVisited: !next } : a)
      );
      setSelectedAttraction((prev) =>
        prev && (prev.attractionId ?? prev._id) === realId ? { ...prev, isVisited: !next } : prev
      );
      shiftCityBucket(attraction.city, attraction.country, newKey, oldKey);
      toast.error("Couldn't update visited status. Please try again.");
    }
  }

  const [verifiedToggling, setVerifiedToggling] = useState(false);

  // Admin-only — updateAttraction's PUT rejects `verified` from anyone whose role isn't
  // "admin" (403), so the button that calls this is itself gated on user.role === "admin".
  async function handleToggleVerified(attraction: Attraction) {
    if (!token) return;
    const realId = attraction.attractionId ?? attraction._id;
    const next = !attraction.verified;
    const oldKey = bucketKeyFor(attraction, {});
    const newKey = bucketKeyFor(attraction, { verified: next });
    shiftCityBucket(attraction.city, attraction.country, oldKey, newKey);
    setVerifiedToggling(true);
    try {
      await updateAttraction(realId, token, { verified: next });
      const patch = (a: Attraction) => ((a.attractionId ?? a._id) === realId ? { ...a, verified: next } : a);
      setCityAttractions((prev) => prev.map(patch));
      setCountryAttractions((prev) => prev.map(patch));
      setWorldAttractions((prev) => prev.map(patch));
      setSelectedAttraction((prev) => (prev ? patch(prev) : prev));
      toast.success(next ? "Marked as verified" : "Unmarked as verified");
    } catch {
      shiftCityBucket(attraction.city, attraction.country, newKey, oldKey);
      toast.error("Couldn't update verified status. Please try again.");
    } finally {
      setVerifiedToggling(false);
    }
  }

  function toggleMeasureMode() {
    setMeasureMode((prev) => {
      const next = !prev;
      if (!next) {
        setMeasurePoints([]);
        setMeasureRoute(null);
        setMeasureSearchQuery("");
        setMeasureSearchSuggestions([]);
      }
      return next;
    });
  }

  function addMeasurePoint(point: MeasurePoint) {
    // Once 2 points are set, a new selection replaces the oldest (FIFO) so the tool
    // stays ready for the next comparison without an explicit "clear" step.
    setMeasurePoints((prev) => (prev.length < 2 ? [...prev, point] : [prev[1], point]));
  }

  function handleMeasureMapClick(lat: number, lng: number) {
    addMeasurePoint({ kind: "custom", lat, lng });
  }

  function handleCustomPinClick(lat: number, lng: number) {
    setPinToAttractionCoords({ lat, lng });
  }

  async function handlePinAttractionSave(data: AttractionFormData) {
    if (!token || !pinToAttractionCoords) return;
    const { lat, lng } = pinToAttractionCoords;
    let newAttraction: Attraction;
    setPageError(null);
    try {
      newAttraction = (await createAttraction(token, data)) as Attraction;
    } catch {
      setPageError("Couldn't save the attraction. Please try again.");
      return;
    }
    setPinToAttractionCoords(null);
    // The dropped pin's job is done — drop it from the measure tool now that it's a
    // real saved attraction, rather than leaving a stale duplicate-looking pin behind.
    setMeasurePoints((prev) => prev.filter((p) => !(p.kind === "custom" && p.lat === lat && p.lng === lng)));
    if (selectedCity && newAttraction.city === selectedCity) {
      setCityAttractions((prev) => [...prev, newAttraction]);
    }
    if (selectedCountry && newAttraction.country === selectedCountry) {
      setCountryAttractions((prev) => [...prev, newAttraction]);
    }
    setWorldAttractions((prev) => (worldAttractionsLoaded ? [...prev, newAttraction] : prev));
    setCitiesReloadKey((k) => k + 1);
    toast.success("Attraction saved");
  }

  async function handleTripSelect(trip: Trip) {
    if (!token || !attractionForTripPicker) return;
    const realId = attractionForTripPicker.attractionId ?? attractionForTripPicker._id;
    setTripPickerOpen(false);
    try {
      await addAttractionToTrip(trip._id, token, { existingAttractionId: attractionForTripPicker._id });
      toast.success(`Added to ${trip.name}`);

      const appendTripName = (a: Attraction) =>
        (a.attractionId ?? a._id) === realId && !(a.usedInTripNames ?? []).includes(trip.name)
          ? { ...a, usedInTripNames: [...(a.usedInTripNames ?? []), trip.name] }
          : a;
      setCityAttractions((prev) => prev.map(appendTripName));
      setCountryAttractions((prev) => prev.map(appendTripName));
      setWorldAttractions((prev) => prev.map(appendTripName));
      setSelectedAttraction((prev) => (prev ? appendTripName(prev) : prev));
    } catch {
      toast.error(`Couldn't add to ${trip.name}. Please try again.`);
    }
  }

  function handleMeasureSearchChange(val: string) {
    setMeasureSearchQuery(val);
    if (measureSearchDebounceRef.current) clearTimeout(measureSearchDebounceRef.current);
    if (!val.trim()) { setMeasureSearchSuggestions([]); return; }
    measureSearchDebounceRef.current = setTimeout(async () => {
      setMeasureSearching(true);
      try {
        setMeasureSearchSuggestions((await searchLocation(val)) as LocationSearchResult[]);
      } catch {
        setMeasureSearchSuggestions([]);
      } finally {
        setMeasureSearching(false);
      }
    }, 400);
  }

  function handleMeasureSearchSelect(result: LocationSearchResult) {
    const lat = parseFloat(result.lat);
    const lng = parseFloat(result.lon);
    addMeasurePoint({ kind: "custom", lat, lng });
    mapRef.current?.flyToCity(lat, lng);
    setMeasureSearchQuery(result.display_name.split(",").slice(0, 2).join(", ").trim());
    setMeasureSearchSuggestions([]);
  }

  function handleMeasureAttractionSelect(attraction: Attraction) {
    setMeasurePoints((prev) => {
      const idx = prev.findIndex((p) => p.kind === "attraction" && p.attraction._id === attraction._id);
      if (idx !== -1) return prev.filter((_, i) => i !== idx);
      return prev.length < 2 ? [...prev, { kind: "attraction", attraction }] : [prev[1], { kind: "attraction", attraction }];
    });
  }

  function handleAttractionMarkerClick(attraction: Attraction) {
    if (measureMode) handleMeasureAttractionSelect(attraction);
    else setSelectedAttraction(attraction);
  }

  // Current view level
  const view = selectedCity ? "city" : selectedRegion ? "region" : selectedCountry ? "country" : "world";

  return (
    <div className={styles.page}>
      {/* Mobile backdrop */}
      {sidebarOpen && (
        <div
          className={styles.backdrop}
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Mobile bar — in document flow, always reachable regardless of Leaflet z-index */}
      <div className={styles.mobileBar}>
        <span className={styles.mobileBarLabel}>
          {view === "city"
            ? (selectedCity ?? "")
            : view === "region"
            ? (selectedRegion ?? "")
            : view === "country"
            ? (selectedCountry ?? "")
            : "Explore"}
        </span>
        <button
          type="button"
          className={styles.mobileBarBtn}
          onClick={() => setSidebarOpen((v) => !v)}
          aria-label={`${sidebarOpen ? "Close" : "Open"} panel${activeFilterCount > 0 ? ` (${activeFilterCount} active)` : ""}`}
          aria-expanded={sidebarOpen}
        >
          {sidebarOpen
            ? <X size={18} aria-hidden="true" />
            : <SlidersHorizontal size={18} aria-hidden="true" />}
          {activeFilterCount > 0 && !sidebarOpen && (
            <span className={styles.filterBadge} aria-hidden="true">
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>

      {/* ── Sidebar ── */}
      <aside
        className={`${styles.sidebar} ${sidebarOpen ? styles.sidebarOpen : ""}`}
        aria-label="Explore filters"
      >
        {/* Header + scroll area share one scroll region, so filter toggles that expand
            tall (e.g. Category & type + Food style both open) don't get clipped with no
            way to reach the content below — only the footer (Add Attraction/Measure
            distance) stays pinned outside this, as a sibling after it. */}
        <div className={styles.sidebarScrollWrapper}>
        <div className={styles.sidebarHeader}>
          <div className={styles.sidebarHeaderTop}>
            <h1 className={styles.sidebarTitle}>
              <Globe size={18} className={styles.sidebarTitleIcon} aria-hidden="true" />
              Explore
            </h1>
            <button
              type="button"
              className={styles.sidebarClose}
              onClick={() => setSidebarOpen(false)}
              aria-label="Close filters"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <div className={styles.filterGroup}>
          <button
            type="button"
            className={styles.filterGroupToggle}
            onClick={() => setFiltersExpanded((v) => !v)}
            aria-expanded={filtersExpanded}
            aria-controls="explore-filter-group-body"
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            Filters
            {activeFilterCount > 0 && (
              <span className={styles.chipFilterBadge}>{activeFilterCount}</span>
            )}
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={`${styles.chipFilterChevron} ${filtersExpanded ? styles.chipFilterChevronOpen : ""}`}
            />
          </button>
          <div
            id="explore-filter-group-body"
            className={`${styles.filterGroupBody} ${filtersExpanded ? styles.filterGroupBodyOpen : ""}`}
          >

          {/* Visited status + "used in my trips" are both private per-user facts, hidden
              entirely for anonymous visitors. Collapsible so the sidebar stays compact
              when not in use — matching AttractionFilter's collapsible chip pattern
              (chipFilterToggle/chipFilterCollapse) — but defaults open whenever a filter
              is already active, so active state is never hidden from the user. */}
          {user && (
            <div>
              <button
                type="button"
                className={styles.chipFilterToggle}
                onClick={() => setVisitedPickerOpen((v) => !v)}
                aria-expanded={visitedPickerOpen}
                aria-controls={visitedPickerCollapseId}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                Visited &amp; trip status
                {(visitedFilter !== "all" || tripUsageFilter !== "all") && (
                  <span className={styles.chipFilterBadge}>
                    {(visitedFilter !== "all" ? 1 : 0) + (tripUsageFilter !== "all" ? 1 : 0)}
                  </span>
                )}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={`${styles.chipFilterChevron} ${visitedPickerOpen ? styles.chipFilterChevronOpen : ""}`}
                />
              </button>
              <div
                id={visitedPickerCollapseId}
                className={`${styles.chipFilterCollapse} ${visitedPickerOpen ? styles.chipFilterCollapseOpen : ""}`}
              >
                <div className={styles.chipFilterInner}>
                  <div className={styles.chipGroup} role="radiogroup" aria-label="Filter by visited status">
                    <button
                      type="button"
                      className={`${styles.chip} ${visitedFilter === "all" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={visitedFilter === "all"}
                      onClick={() => setVisitedFilter("all")}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className={`${styles.chip} ${visitedFilter === "visited" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={visitedFilter === "visited"}
                      onClick={() => setVisitedFilter("visited")}
                    >
                      <Check size={12} aria-hidden="true" />
                      Visited
                    </button>
                    <button
                      type="button"
                      className={`${styles.chip} ${visitedFilter === "unvisited" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={visitedFilter === "unvisited"}
                      onClick={() => setVisitedFilter("unvisited")}
                    >
                      <X size={12} aria-hidden="true" />
                      Unvisited
                    </button>
                  </div>

                  <div className={styles.chipGroup} role="radiogroup" aria-label="Filter by trip usage">
                    <button
                      type="button"
                      className={`${styles.chip} ${tripUsageFilter === "all" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={tripUsageFilter === "all"}
                      onClick={() => setTripUsageFilter("all")}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className={`${styles.chip} ${tripUsageFilter === "used" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={tripUsageFilter === "used"}
                      onClick={() => setTripUsageFilter("used")}
                    >
                      <Luggage size={12} aria-hidden="true" />
                      In my trips
                    </button>
                    <button
                      type="button"
                      className={`${styles.chip} ${tripUsageFilter === "unused" ? styles.chipActive : ""}`}
                      role="radio"
                      aria-checked={tripUsageFilter === "unused"}
                      onClick={() => setTripUsageFilter("unused")}
                    >
                      <X size={12} aria-hidden="true" />
                      Not in my trips
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Verified status — an admin-curated fact about the attraction itself, not
              per-user, so (unlike the visited/trip-usage picker above) this is shown to
              every visitor, logged in or not. Its own collapsible section rather than
              piggybacking on the category/type AttractionFilter below, since that one is
              only rendered when categories/types are actually present in scope — verified
              filtering should work even when they aren't. */}
          <div>
            <button
              type="button"
              className={styles.chipFilterToggle}
              onClick={() => setVerifiedPickerOpen((v) => !v)}
              aria-expanded={verifiedPickerOpen}
              aria-controls={verifiedPickerCollapseId}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              Verified
              {verifiedFilter !== "all" && (
                <span className={styles.chipFilterBadge}>1</span>
              )}
              <ChevronDown
                size={14}
                aria-hidden="true"
                className={`${styles.chipFilterChevron} ${verifiedPickerOpen ? styles.chipFilterChevronOpen : ""}`}
              />
            </button>
            <div
              id={verifiedPickerCollapseId}
              className={`${styles.chipFilterCollapse} ${verifiedPickerOpen ? styles.chipFilterCollapseOpen : ""}`}
            >
              <div className={styles.chipFilterInner}>
                <div className={styles.chipGroup} role="radiogroup" aria-label="Filter by verified status">
                  <button
                    type="button"
                    className={`${styles.chip} ${verifiedFilter === "all" ? styles.chipActive : ""}`}
                    role="radio"
                    aria-checked={verifiedFilter === "all"}
                    onClick={() => setVerifiedFilter("all")}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className={`${styles.chip} ${verifiedFilter === "verified" ? styles.chipActive : ""}`}
                    role="radio"
                    aria-checked={verifiedFilter === "verified"}
                    onClick={() => setVerifiedFilter("verified")}
                  >
                    <BadgeCheck size={12} aria-hidden="true" />
                    Verified
                  </button>
                  <button
                    type="button"
                    className={`${styles.chip} ${verifiedFilter === "unverified" ? styles.chipActive : ""}`}
                    role="radio"
                    aria-checked={verifiedFilter === "unverified"}
                    onClick={() => setVerifiedFilter("unverified")}
                  >
                    <X size={12} aria-hidden="true" />
                    Not verified
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Category/type filter chips. At world view (no country picked yet), these are
              scoped by worldAvailableCategories/worldViewTypes once worldAttractions has
              loaded (same visited/trip-usage/verified-aware narrowing as availableCategories/
              availableTypes below), falling back to the full global list before that fetch
              resolves — selecting a category also re-fetches `cities` filtered server-side
              (see the cities effect above), independent of this local scoping. At country/
              city view, scoped to the current selection as before. Rendered once here, right
              under the visited/trip-status picker, instead of duplicated inside both the
              country- and city-view blocks below. */}
          {(view === "world" ? worldAvailableCategories.length > 0 : availableCategories.length > 0 || availableTypes.length > 0) && (
            <AttractionFilter
              hideSearch
              collapsible
              collapsibleLabel="Category & type"
              categories={view === "world" ? worldAvailableCategories : availableCategories}
              selectedCategories={selectedCategories}
              onCategoriesChange={handleCategoriesChange}
              categoryLabel="Categories"
              types={view === "world" ? worldViewTypes : availableTypes}
              selectedTypes={selectedTypes}
              onTypesChange={setSelectedTypes}
              typeLabel="Types"
            />
          )}

          {/* Food style filter — only meaningful once "Dining" is a selected category. At
              world view, uses the global food style list (worldViewFoodStyles) same as
              category/type above. */}
          {isDiningSelected && (view === "world" ? worldViewFoodStyles : availableFoodStyles).length > 0 && (
            <div>
              <button
                type="button"
                className={styles.chipFilterToggle}
                onClick={() => setFoodStylePickerOpen((v) => !v)}
                aria-expanded={foodStylePickerOpen}
                aria-controls={foodStylePickerCollapseId}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                Food style
                {selectedFoodStyles.length > 0 && (
                  <span className={styles.chipFilterBadge}>{selectedFoodStyles.length}</span>
                )}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={`${styles.chipFilterChevron} ${foodStylePickerOpen ? styles.chipFilterChevronOpen : ""}`}
                />
              </button>
              <div
                id={foodStylePickerCollapseId}
                className={`${styles.chipFilterCollapse} ${foodStylePickerOpen ? styles.chipFilterCollapseOpen : ""}`}
              >
                <div className={styles.chipFilterInner}>
                  <div className={styles.chipGroup} role="group" aria-label="Filter by food style">
                    {(view === "world" ? worldViewFoodStyles : availableFoodStyles).map((fs) => {
                      const active = selectedFoodStyles.includes(fs);
                      return (
                        <button
                          key={fs}
                          type="button"
                          className={`${styles.chip} ${active ? styles.chipActive : ""}`}
                          aria-pressed={active}
                          onClick={() =>
                            setSelectedFoodStyles((prev) =>
                              active ? prev.filter((n) => n !== fs) : [...prev, fs]
                            )
                          }
                        >
                          {fs}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Shop style filter — only meaningful once "Shopping" is a selected category. At
              world view, uses the global shop style list (worldViewShopStyles) same as
              category/type above. Chips are plain text, matching the food-style chips above. */}
          {isShoppingSelected && (view === "world" ? worldViewShopStyles : availableShopStyles).length > 0 && (
            <div>
              <button
                type="button"
                className={styles.chipFilterToggle}
                onClick={() => setShopStylePickerOpen((v) => !v)}
                aria-expanded={shopStylePickerOpen}
                aria-controls={shopStylePickerCollapseId}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                Shop style
                {selectedShopStyles.length > 0 && (
                  <span className={styles.chipFilterBadge}>{selectedShopStyles.length}</span>
                )}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={`${styles.chipFilterChevron} ${shopStylePickerOpen ? styles.chipFilterChevronOpen : ""}`}
                />
              </button>
              <div
                id={shopStylePickerCollapseId}
                className={`${styles.chipFilterCollapse} ${shopStylePickerOpen ? styles.chipFilterCollapseOpen : ""}`}
              >
                <div className={styles.chipFilterInner}>
                  <div className={styles.chipGroup} role="group" aria-label="Filter by shop style">
                    {(view === "world" ? worldViewShopStyles : availableShopStyles).map((ss) => {
                      const active = selectedShopStyles.includes(ss);
                      return (
                        <button
                          key={ss}
                          type="button"
                          className={`${styles.chip} ${active ? styles.chipActive : ""}`}
                          aria-pressed={active}
                          onClick={() =>
                            setSelectedShopStyles((prev) =>
                              active ? prev.filter((n) => n !== ss) : [...prev, ss]
                            )
                          }
                        >
                          {ss}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}
          </div>
          </div>
        </div>

        {/* ── Scrollable content area ── */}
        <div className={styles.sidebarScrollArea}>
          <FormErrorBanner message={pageError} />

          {/* World view */}
          {view === "world" && (
            <>
              {!citiesLoading && citiesLoadError ? (
                <>
                  <p className={styles.worldPrompt}>
                    Couldn&apos;t load destinations. Please try again.
                  </p>
                  <button
                    type="button"
                    className={styles.clearBtn}
                    onClick={() => setCitiesReloadKey((k) => k + 1)}
                  >
                    Try again
                  </button>
                </>
              ) : !citiesLoading && countries.length === 0 && cities.length === 0 ? (
                <p className={styles.worldPrompt}>
                  No attractions have been added yet.
                  <br />
                  Be the first to add one!
                </p>
              ) : !citiesLoading && countries.length === 0 ? (
                <>
                  <p className={styles.worldPrompt}>
                    No destinations match the selected filters.
                    <br />
                    Try a different one above.
                  </p>
                  {hasActiveFilters && (
                    <div className={styles.emptyRecovery}>
                      <button type="button" className={styles.emptyClearBtn} onClick={clearAllFilters}>
                        Clear filters
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <p className={styles.worldPrompt}>
                  Choose a country from the map or list below to see available cities.
                </p>
              )}
              {!citiesLoading && worldAttractionTotal > 0 && (
                <p className={styles.cityCount}>
                  {worldAttractionShown !== worldAttractionTotal
                    ? `${worldAttractionShown.toLocaleString()} of ${worldAttractionTotal.toLocaleString()} attractions`
                    : `${worldAttractionTotal.toLocaleString()} attraction${worldAttractionTotal !== 1 ? "s" : ""}`}
                </p>
              )}
              {!citiesLoading && countries.length > 0 && (
                <div className={styles.cityList}>
                  <span className={styles.cityListLabel}>Countries</span>
                  {countries.map((c) => (
                    <button
                      key={c.name}
                      type="button"
                      className={styles.cityPill}
                      onClick={() => handleCountrySelect(c)}
                    >
                      <CountryFlag country={c.name} className={styles.inlineFlag} />{c.name}
                      <span className={styles.cityPillCount}>{c.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {/* Country view */}
          {view === "country" && (
            <>
              <button type="button" className={styles.backBtn} onClick={handleBackToWorld}>
                <ChevronLeft size={15} aria-hidden="true" />
                World view
              </button>
              <h2 className={styles.cityHeading}><CountryFlag country={selectedCountry} className={styles.inlineFlag} />{selectedCountry}</h2>
              <p className={styles.cityCount}>
                {regionsInCountry.length > 0
                  ? `${regionsInCountry.length} region${regionsInCountry.length !== 1 ? "s" : ""} · ${unregionedCitiesInCountry.length} cit${unregionedCitiesInCountry.length !== 1 ? "ies" : "y"}`
                  : `${citiesInCountry.length} cit${citiesInCountry.length !== 1 ? "ies" : "y"}`}
              </p>

              {countryAttractions.length > 0 && (
                <p className={styles.cityCount}>
                  {filteredCountryAttractions.length} of {countryAttractions.length} attraction
                  {countryAttractions.length !== 1 ? "s" : ""}
                </p>
              )}

              {regionsInCountry.length > 0 && (
                <div className={styles.cityList}>
                  <span className={styles.cityListLabel}>Regions</span>
                  {regionsInCountry.filter((r) => regionCountFor(r) > 0).map((r) => (
                    <button
                      key={r.name}
                      type="button"
                      className={styles.cityPill}
                      onClick={() => handleRegionSelect(r)}
                    >
                      {r.name}
                      <span className={styles.cityPillCount}>{regionCountFor(r)}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className={styles.cityList}>
                <span className={styles.cityListLabel}>Cities</span>
                {(regionsInCountry.length > 0 ? unregionedCitiesInCountry : citiesInCountry).filter((c) => cityCountFor(c) > 0).map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    className={styles.cityPill}
                    onClick={() => handleCitySelect(c)}
                  >
                    {c.name}
                    <span className={styles.cityPillCount}>{cityCountFor(c)}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {/* Region view — mirrors country view exactly, one level scoped down */}
          {view === "region" && (
            <>
              <button type="button" className={styles.backBtn} onClick={handleBackFromRegion}>
                <ChevronLeft size={15} aria-hidden="true" />
                <CountryFlag country={selectedCountry} />
                {selectedCountry}
              </button>
              <h2 className={styles.cityHeading}>{selectedRegion}</h2>
              <p className={styles.cityCount}>
                {citiesInRegion.length} cit{citiesInRegion.length !== 1 ? "ies" : "y"}
              </p>

              {filteredRegionAttractions.length > 0 && (
                <p className={styles.cityCount}>
                  {filteredRegionAttractions.length} attraction{filteredRegionAttractions.length !== 1 ? "s" : ""}
                </p>
              )}

              <div className={styles.cityList}>
                <span className={styles.cityListLabel}>Cities</span>
                {citiesInRegion.filter((c) => cityCountForInRegion(c) > 0).map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    className={styles.cityPill}
                    onClick={() => handleCitySelect(c)}
                  >
                    {c.name}
                    <span className={styles.cityPillCount}>{cityCountForInRegion(c)}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {/* City view — scrollable content only (footer is below, outside scroll) */}
          {view === "city" && (
            <>
              <button type="button" className={styles.backBtn} onClick={handleBackFromCity}>
                <ChevronLeft size={15} aria-hidden="true" />
                {!selectedRegion && <CountryFlag country={selectedCountry} />}{selectedRegion ?? selectedCountry}
              </button>
              <h2 className={styles.cityHeading}>{selectedCity}</h2>
              <p className={styles.cityCount}>
                {filteredAttractions.length} of {cityAttractions.length} attraction
                {cityAttractions.length !== 1 ? "s" : ""}
              </p>

              {cityAttractions.length === 0 && !attractionsLoading && (
                <p className={styles.worldPrompt}>
                  No attractions in {selectedCity} yet.
                  <br />
                  Use Add Attraction below to add the first one.
                </p>
              )}

              {filteredAttractions.length === 0 && cityAttractions.length > 0 && !attractionsLoading && (
                <>
                  <p className={styles.worldPrompt}>No attractions match the selected filters.</p>
                  {hasActiveFilters && (
                    <div className={styles.emptyRecovery}>
                      <button type="button" className={styles.emptyClearBtn} onClick={clearAllFilters}>
                        Clear filters
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>

        {/* ── Measure-distance panel: shown once a country is selected, any deeper view ── */}
        {(view === "country" || view === "region" || view === "city") && measureMode && (
          <div className={styles.measurePanel}>
            <div className={styles.measureSearchWrapper}>
              <Search size={14} aria-hidden="true" className={styles.measureSearchIcon} />
              <input
                type="text"
                value={measureSearchQuery}
                onChange={(e) => handleMeasureSearchChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setMeasureSearchSuggestions([]); }}
                placeholder="Search for a location to drop a pin…"
                className={styles.measureSearchInput}
                aria-label="Search for a location"
                aria-autocomplete="list"
                aria-expanded={measureSearchSuggestions.length > 0}
                autoComplete="off"
              />
              {measureSearching && <span className={styles.measureSearchSpinner} aria-label="Searching…" />}
              {measureSearchSuggestions.length > 0 && (
                <ul className={styles.measureSuggestions} role="listbox" aria-label="Location suggestions">
                  {measureSearchSuggestions.map((r, i) => (
                    <li key={i} role="option" aria-selected={false}>
                      <button
                        type="button"
                        className={styles.measureSuggestionItem}
                        onClick={() => handleMeasureSearchSelect(r)}
                      >
                        {r.display_name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p className={styles.measureHint} aria-live="polite">
              {measurePoints.length === 0
                ? "Click the map, search a location, or pick an attraction to pick your first point."
                : measurePoints.length === 1
                ? "Pick a second point — another attraction, a search result, or click the map."
                : null}
            </p>
            {measurePoints.length === 2 && (
              <div className={styles.legRow}>
                <div className={styles.legHeader}>
                  <span className={styles.legName}>
                    {measurePointLabel(measurePoints[0])} → {measurePointLabel(measurePoints[1])}
                  </span>
                  <div className={styles.legRight}>
                    <div className={styles.modeGroup} role="group" aria-label="Travel mode">
                      <button type="button"
                        className={`${styles.modeBtn} ${measureLegMode === "walk" ? styles.modeBtnActive : ""}`}
                        onClick={() => setMeasureLegMode("walk")}
                        aria-pressed={measureLegMode === "walk"} aria-label="Walk">
                        <Footprints size={14} aria-hidden="true" />
                      </button>
                      <button type="button"
                        className={`${styles.modeBtn} ${measureLegMode === "car" ? styles.modeBtnActive : ""}`}
                        onClick={() => setMeasureLegMode("car")}
                        aria-pressed={measureLegMode === "car"} aria-label="Drive">
                        <Car size={14} aria-hidden="true" />
                      </button>
                      <button type="button"
                        className={`${styles.modeBtn} ${measureLegMode === "transit" ? styles.modeBtnActive : ""}`}
                        onClick={() => setMeasureLegMode("transit")}
                        aria-pressed={measureLegMode === "transit"} aria-label="Public transport">
                        <Bus size={14} aria-hidden="true" />
                      </button>
                    </div>
                    <span className={styles.legTime}>
                      {measureRouteLoading
                        ? <Loader2 size={12} className={styles.legSpinner} aria-label="Loading route…" />
                        : measureRoute ? formatLegDuration(measureRoute) : "—"}
                    </span>
                  </div>
                </div>
                {/* Step breakdown — transit only; walk/car always return one redundant
                    step that just repeats the duration already shown above */}
                {measureLegMode === "transit" && measureRoute && measureRoute.steps.length > 0 && (
                  <ol className={styles.stepList}>
                    {measureRoute.steps.map((step, si) => (
                      <li key={si} className={styles.stepItem}>
                        <span className={styles.stepIcon} aria-hidden="true">
                          {step.icon === "walk"    ? <Footprints size={11} /> :
                           step.icon === "transit" ? <Bus size={11} />        :
                                                     <Car size={11} />}
                        </span>
                        {step.badge && (
                          <span className={styles.stepBadge} aria-label={`Line ${step.badge}`}>
                            {step.badge}
                          </span>
                        )}
                        <span className={styles.stepLabel}>{step.label}</span>
                        <span className={styles.stepTime}>{formatStepDuration(step.durationSec)}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}
          </div>
        )}

        </div>

        {/* ── Footer: pinned at the bottom outside scroll ── */}
        {(view === "world" || view === "country" || view === "region" || view === "city") && (
          <div className={styles.sidebarFooter}>
            {hasActiveFilters && (
              <button
                type="button"
                className={styles.clearBtn}
                onClick={clearAllFilters}
              >
                Clear filters
              </button>
            )}
            {/* Available at every step (world/country/region/city) — the form reflects
                whichever of country/city is currently selected, editable rather than
                locked, since Explore isn't scoped to one destination the way a trip is. */}
            {user && (
              <button
                type="button"
                className={styles.addBtn}
                onClick={() => setAddModalOpen(true)}
              >
                <Plus size={16} aria-hidden="true" />
                Add Attraction
              </button>
            )}
            {(view === "country" || view === "region" || view === "city") && (
              <button
                type="button"
                className={`${styles.addBtn} ${measureMode ? styles.addBtnActive : ""}`}
                onClick={toggleMeasureMode}
                aria-pressed={measureMode}
              >
                {measureMode ? <X size={16} aria-hidden="true" /> : <Ruler size={16} aria-hidden="true" />}
                {measureMode ? "Exit measuring" : "Measure distance"}
              </button>
            )}
          </div>
        )}
      </aside>

      {/* ── Map area ── */}
      <div className={styles.mapArea}>
        {attractionsLoading && (
          <div className={styles.mapLoadingOverlay} aria-live="polite" aria-label="Loading attractions">
            <Spinner />
          </div>
        )}

        {/* Map/grid toggle — available at every level, world view included; world's grid
            renders from the lazily-fetched worldAttractions (see the effect above). */}
        {(view === "world" || view === "country" || view === "region" || view === "city") && (
          <div className={styles.viewModeToggle} role="group" aria-label="Map or grid view">
            <button
              type="button"
              className={`${styles.viewModeBtn} ${viewMode === "map" ? styles.viewModeBtnActive : ""}`}
              onClick={() => setViewMode("map")}
              aria-pressed={viewMode === "map"}
            >
              <MapIcon size={14} aria-hidden="true" />
              Map
            </button>
            <button
              type="button"
              className={`${styles.viewModeBtn} ${viewMode === "grid" ? styles.viewModeBtnActive : ""}`}
              onClick={() => setViewMode("grid")}
              aria-pressed={viewMode === "grid"}
            >
              <LayoutGrid size={14} aria-hidden="true" />
              Grid
            </button>
          </div>
        )}

        {viewMode === "map" ? (
          <ExploreMapWidget
            countries={countries}
            selectedCountry={selectedCountry}
            regions={regionsInCountry}
            selectedRegion={selectedRegion}
            selectedCity={selectedCity}
            cities={mapCities}
            attractions={
              view === "region" ? filteredRegionAttractions
              : view === "country" ? filteredCountryAttractions
              : filteredAttractions
            }
            onCountryClick={handleCountrySelect}
            onRegionClick={handleRegionSelect}
            onCityClick={handleCitySelect}
            onAttractionClick={handleAttractionMarkerClick}
            mapRef={mapRef}
            measureMode={measureMode}
            measurePoints={measurePoints}
            measureLegMode={measureLegMode}
            measureRoute={measureRoute}
            onMeasureMapClick={handleMeasureMapClick}
            onCustomPinClick={handleCustomPinClick}
          />
        ) : (
          <div className={styles.gridArea} ref={gridRef}>
            <div className={styles.gridSearchWrapper}>
              <Search size={14} aria-hidden="true" className={styles.gridSearchIcon} />
              <input
                type="search"
                value={gridSearchQuery}
                onChange={(e) => setGridSearchQuery(e.target.value)}
                placeholder="Search attractions by name…"
                className={styles.gridSearchInput}
                aria-label="Search attractions by name"
              />
            </div>
            {gridAttractions.length === 0 && !attractionsLoading ? (
              <>
                <p className={styles.worldPrompt}>No attractions match the selected filters.</p>
                {hasActiveFilters && (
                  <div className={styles.emptyRecovery}>
                    <button type="button" className={styles.emptyClearBtn} onClick={clearAllFilters}>
                      Clear filters
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className={styles.grid}>
                  {paginatedGridAttractions.map((a) => (
                    <AttractionGridCard
                      key={a._id}
                      attraction={a}
                      onClick={setSelectedAttraction}
                      currentUserId={user?._id}
                      onAddToTrip={user ? (attr) => {
                        setAttractionForTripPicker(attr);
                        setTripPickerOpen(true);
                      } : undefined}
                      onEdit={setEditingAttraction}
                      onDelete={handleDeleteAttraction}
                      onBrandDeleted={handleBrandDeleted}
                    />
                  ))}
                </div>
                {gridTotalPages > 1 && (
                  <div className={styles.gridPagination}>
                    <button
                      type="button"
                      className={styles.paginationBtn}
                      onClick={() => setGridPage((p) => p - 1)}
                      disabled={gridPage === 1}
                      aria-label="Go to previous page"
                    >
                      <ChevronLeft size={14} aria-hidden="true" />
                    </button>
                    <span className={styles.paginationInfo}>Page {gridPage} of {gridTotalPages}</span>
                    <button
                      type="button"
                      className={styles.paginationBtn}
                      onClick={() => setGridPage((p) => p + 1)}
                      disabled={gridPage === gridTotalPages}
                      aria-label="Go to next page"
                    >
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <AttractionDetailModal
        attraction={selectedAttraction}
        onClose={() => setSelectedAttraction(null)}
        onNavigateToAttraction={setSelectedAttraction}
        canEdit={!!user && selectedAttraction?.ownerId === user._id}
        onEdit={() => setEditingAttraction(selectedAttraction)}
        onDelete={selectedAttraction ? () => handleDeleteAttraction(selectedAttraction) : undefined}
        onBrandDeleted={handleBrandDeleted}
        onAddToTrip={user ? () => {
          setAttractionForTripPicker(selectedAttraction);
          setTripPickerOpen(true);
        } : undefined}
        isVisited={selectedAttraction?.isVisited}
        onToggleVisited={
          token && selectedAttraction?.attractionId
            ? () => handleToggleVisited(selectedAttraction)
            : undefined
        }
        onToggleVerified={
          token && user?.role === "admin" && selectedAttraction
            ? () => handleToggleVerified(selectedAttraction)
            : undefined
        }
        verifiedToggling={verifiedToggling}
      />

      <TripPickerModal
        isOpen={tripPickerOpen}
        onClose={() => setTripPickerOpen(false)}
        onSelect={handleTripSelect}
        token={token}
        country={attractionForTripPicker?.country ?? ""}
      />

      {addModalOpen && (
        <NewAttractionModal
          isOpen={addModalOpen}
          onClose={() => setAddModalOpen(false)}
          onSave={handleAddSave}
          prefillCountry={selectedCountry ?? undefined}
          prefillCity={selectedCity ?? undefined}
          token={token}
        />
      )}

      {editingAttraction && (
        <NewAttractionModal
          isOpen={!!editingAttraction}
          initialData={attractionToFormData(editingAttraction)}
          onClose={() => setEditingAttraction(null)}
          onSave={handleEditSave}
          editingAttractionId={editingAttraction._id}
          token={token}
        />
      )}

      {pinToAttractionCoords && (
        <NewAttractionModal
          isOpen={!!pinToAttractionCoords}
          initialCoordinates={pinToAttractionCoords}
          onClose={() => setPinToAttractionCoords(null)}
          onSave={handlePinAttractionSave}
          token={token}
        />
      )}
    </div>
  );
}
