"use client";

import {
  useState,
  useEffect,
  useRef,
  type ChangeEvent,
} from "react";
import { MapPin, Clock, Calendar, ChevronDown, AlertCircle, Loader2, Tag, Globe, Building, Layers, Timer, Wallet, Check, FileText, X, Building2, Search, UtensilsCrossed, ShoppingBag, Plus, Image as ImageIcon, Copy } from "lucide-react";
import type {
  AttractionFormData,
  Coordinates,
  DurationUnit,
  NewAttractionModalProps,
  OpeningHours,
  PriceTabDraft,
  PrimaryCellRef,
  SeasonalHoursEntry,
} from "./attraction.types";
import {
  COUNTRIES,
  DAY_KEYS,
} from "./attraction.constants";
import { CurrencySelect } from "@/components/CurrencySelect";
import { SearchableSelect } from "@/components/SearchableSelect";
import { searchLocation } from "@/services";
import { AttractionTypePicker } from "@/components/AttractionTypePicker";
import { CoverImageField } from "@/components";
import { CountryFlag } from "@/components/CountryFlag";
import type { PhotoCrop } from "@/lib";
import { ModalShell } from "@/components/Modal";
import { MapPicker } from "./MapPicker";
import { OpeningHoursGrid } from "./OpeningHoursGrid";
import { MonthsGrid } from "./MonthsGrid";
import { SeasonalRangePicker } from "./SeasonalRangePicker";
import { ParentAttractionPicker } from "./ParentAttractionPicker";
import { PriceTierEditor } from "./PriceTierEditor";
import { buildInitialHours, normalizeOpeningHours, hasOpeningHoursData, isAllDay24h, isValidUrl, isYearRound, ALL_MONTHS, deriveOpeningMonthsFromSeasonalHours, formatOpeningMonthsLabel } from "@/lib";
import { useReverseGeocodeAutofill, useAttractionTypes, useFoodStyles, useShopStyles, useBrands, type BrandRecord } from "@/hooks";
import { BrandModal } from "@/components/BrandModal";
import { renderTypeIcon } from "@/components/IconPicker";
import { emptyPriceTab, flatPriceTiersToTabs, tabsToFlatPriceTiers } from "./NewAttractionModal.utils";
import type { Attraction } from "@/types/attraction";
import { getAttraction } from "@/services";
import styles from "./NewAttractionModal.module.css";
import mapPickerStyles from "./MapPicker.module.css";

const HEADING_ID = "new-attraction-modal-title";

// Dining-category types that don't need a food-style/cuisine picker — there's no
// meaningful "cuisine" concept for a bar, ice cream stand, or supermarket the way there
// is for a restaurant, café, food truck, etc.
const NO_FOOD_STYLE_TYPES = new Set(["Bar", "Ice Cream", "Supermarket"]);

// Shopping-category types all get a shop-style/fashion-style picker — Mall, Store, and
// Market are all broad enough that narrowing by style (e.g. "Fashion") is meaningful for
// each of them, so no exclusion set is needed (unlike food styles' NO_FOOD_STYLE_TYPES).

function build24hHours(): OpeningHours {
  return Object.fromEntries(
    DAY_KEYS.map((d) => [d, { closed: false, ranges: [{ open: "00:00", close: "23:59" }] }])
  ) as OpeningHours;
}

interface FieldErrors {
  name?: string;
  country?: string;
  types?: string;
  websiteUrl?: string;
  seasonalHours?: string;
  priceTabs?: string;
}

export function NewAttractionModal({ isOpen, onClose, onSave, defaultCountry, prefillCountry, prefillCity, initialData, initialCoordinates, editingAttractionId, token }: NewAttractionModalProps) {
  const isEditMode = Boolean(initialData);
  // Residences are always treated as open 24/7 — hotels/apartments aren't meaningfully
  // "closed" the way a museum is, so there's no reason to expose hour/month pickers for
  // them. Price and duration are also per-trip concerns for a residence (see
  // AddResidenceModal/IScheduleEntry), not shared-document ones, so this generic edit
  // form (reached e.g. via Explore's "Edit" button on any attraction, including a
  // residence someone else added) hides them rather than risk editing the wrong thing.
  const isEditingResidence = initialData?.subtype === "residence";

  const { findType } = useAttractionTypes();
  const { styles: foodStyleOptions } = useFoodStyles();
  const { styles: shopStyleOptions } = useShopStyles();
  const { brands: brandOptions } = useBrands();

  const [name, setName] = useState("");
  const [country, setCountry] = useState(defaultCountry ?? "");
  const [region, setRegion] = useState("");
  // OpenStreetMap-backed suggestions for the Region field — same debounced-search pattern
  // as LeafletMapWidget's/the Explore measure tool's location search, just without a map.
  const [regionSuggestions, setRegionSuggestions] = useState<{ display_name: string }[]>([]);
  const [regionSearching, setRegionSearching] = useState(false);
  const regionSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [city, setCity] = useState("");
  // OpenStreetMap-backed suggestions for the City field — same debounced-search pattern
  // as the Region field/LeafletMapWidget's/the Explore measure tool's location search.
  const [citySuggestions, setCitySuggestions] = useState<{ display_name: string }[]>([]);
  const [citySearching, setCitySearching] = useState(false);
  const citySearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [coordinates, setCoordinates] = useState<Coordinates | null>(null);
  const [parentAttractionId, setParentAttractionId] = useState<string | null>(null);
  const [parentAttractionName, setParentAttractionName] = useState<string | null>(null);
  const [parentPickerOpen, setParentPickerOpen] = useState(false);
  const [copyingFromParent, setCopyingFromParent] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleCoordinatesChange = useReverseGeocodeAutofill({
    name,
    city,
    onCoordinates: setCoordinates,
    onNameResolved: setName,
    onCityResolved: setCity,
  });
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  const [selectedFoodStyles, setSelectedFoodStyles] = useState<string[]>([]);
  // Food styles only make sense for a dining-type attraction — driven by the selected
  // type's admin-managed category name, not a hardcoded type list — except a couple of
  // Dining types where a "food style"/cuisine concept doesn't apply (a bar or ice cream
  // stand isn't a cuisine in the same sense a restaurant is).
  const isDining = selectedTypes.some((t) => {
    if (NO_FOOD_STYLE_TYPES.has(t)) return false;
    return findType(t)?.category?.trim().toLowerCase() === "dining";
  });
  const [selectedShopStyles, setSelectedShopStyles] = useState<string[]>([]);
  // Shop styles only make sense for a shopping-type attraction — same category-driven
  // gating as isDining above.
  const isShopping = selectedTypes.some((t) => findType(t)?.category?.trim().toLowerCase() === "shopping");
  const [durationValue, setDurationValue] = useState("");
  const [durationUnit, setDurationUnit] = useState<DurationUnit>("hours");
  const [priceTabs, setPriceTabs] = useState<PriceTabDraft[]>(() => [emptyPriceTab()]);
  const [primaryCell, setPrimaryCell] = useState<PrimaryCellRef | null>(() => {
    const tab = priceTabs[0];
    const row = tab?.rows[0];
    const column = tab?.columns[0];
    return tab && row && column ? { tabId: tab.id, rowId: row.id, columnId: column.id } : null;
  });
  const [currency, setCurrency] = useState("USD");
  const [openingHours, setOpeningHours] = useState<OpeningHours>(buildInitialHours);
  const [is24h, setIs24h]               = useState(false);
  const [openingMonths, setOpeningMonths] = useState<number[]>(ALL_MONTHS);
  const [yearRound, setYearRound]         = useState(true);
  const [seasonalHours, setSeasonalHours] = useState<SeasonalHoursEntry[]>([]);
  const [notes, setNotes] = useState("");
  const [photoUrl, setPhotoUrl] = useState("");
  const [photoCrop, setPhotoCrop] = useState<PhotoCrop | undefined>(undefined);
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [brandId, setBrandId] = useState<string | null>(null);
  // The SearchableSelect's own text box — kept separate from brandId so clearing it (or
  // typing a name that isn't an exact match) unlinks the brand without needing a dedicated
  // "X" button, the same free-text-driven pattern the field already uses elsewhere.
  const [brandNameInput, setBrandNameInput] = useState("");
  const [addBrandModalOpen, setAddBrandModalOpen] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [typesOpen, setTypesOpen] = useState(false);
  const [priceOpen, setPriceOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const firstInputRef = useRef<HTMLInputElement>(null);

  // Sync form state each time the modal opens so switching between
  // edit-mode and create-mode always starts with the right values.
  useEffect(() => {
    if (!isOpen) return;
    setName(initialData?.name ?? "");
    setCountry(initialData?.country ?? defaultCountry ?? prefillCountry ?? "");
    setRegion(initialData?.region ?? "");
    setCity(initialData?.city ?? prefillCity ?? "");
    setCoordinates(initialData?.coordinates ?? null);
    setParentAttractionId(initialData?.parentAttractionId ?? null);
    setParentAttractionName(initialData?.parentAttractionName ?? null);
    setSelectedTypes(initialData?.types ?? []);
    setSelectedFoodStyles(initialData?.foodStyles ?? []);
    setSelectedShopStyles(initialData?.shopStyles ?? []);
    setDurationValue(initialData?.durationValue ?? "");
    setDurationUnit(initialData?.durationUnit ?? "hours");
    if (initialData?.prices?.length) {
      const { tabs, primary } = flatPriceTiersToTabs(initialData.prices);
      setPriceTabs(tabs);
      setPrimaryCell(primary);
    } else if (initialData?.price != null) {
      const { tabs, primary } = flatPriceTiersToTabs([{ label: "Regular", amount: initialData.price, isPrimary: true }]);
      setPriceTabs(tabs);
      setPrimaryCell(primary);
    } else {
      // Brand-new attraction with no existing price data — a fresh tab with an empty
      // (not zero-filled) amount field, same starting point as the lazy useState default.
      const tab = emptyPriceTab();
      setPriceTabs([tab]);
      setPrimaryCell({ tabId: tab.id, rowId: tab.rows[0].id, columnId: tab.columns[0].id });
    }
    setCurrency(initialData?.currency ?? "USD");
    const isResidence = initialData?.subtype === "residence";
    const loadedHours = isResidence
      ? build24hHours() // residences are always "open" — no per-day pickers for them
      : hasOpeningHoursData(initialData?.openingHours)
        ? normalizeOpeningHours(initialData?.openingHours)
        : buildInitialHours();
    setOpeningHours(loadedHours);
    const loadedMonths = initialData?.openingMonths?.length ? initialData.openingMonths : ALL_MONTHS;
    setOpeningMonths(loadedMonths);
    setYearRound(isResidence ? true : isYearRound(initialData?.openingMonths));
    setSeasonalHours(
      isResidence
        ? []
        : (initialData?.seasonalHours ?? []).map((entry, i) => ({
            id: `existing-${i}`,
            title: entry.title,
            start: entry.start ?? null,
            end: entry.end ?? null,
            hours: entry.hours,
          }))
    );
    setNotes(initialData?.notes ?? "");
    setPhotoUrl(initialData?.photoUrl ?? "");
    setPhotoCrop(initialData?.photoCrop ?? undefined);
    setWebsiteUrl(initialData?.websiteUrl ?? "");
    setBrandId(initialData?.brandId ?? null);
    setBrandNameInput(initialData?.brandName ?? "");
    setErrors({});
    setTouched({});
    setIs24h(isResidence ? true : isAllDay24h(loadedHours));
    // Pre-fill just the location (e.g. from a dropped map pin) without entering edit
    // mode — reuses the same reverse-geocode auto-fill as a user-driven map click.
    if (!initialData && initialCoordinates) {
      handleCoordinatesChange(initialCoordinates);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Turning 24/7 off would leave seasonal ranges sitting on top of a non-24/7 base, which
  // the rule forbids — the user has to remove those ranges first, so this is blocked here
  // (the toggle is also disabled in the UI while seasonal ranges exist).
  function handle24hToggle(checked: boolean) {
    if (!checked && seasonalHours.length > 0) return;
    setIs24h(checked);
    if (checked) setOpeningHours(build24hHours());
  }

  function handleHoursChange(hours: OpeningHours) {
    setIs24h(false);
    setOpeningHours(hours);
  }

  function addSeasonalHoursEntry() {
    setSeasonalHours((prev) => [
      ...prev,
      { id: `new-${Date.now()}-${prev.length}`, start: null, end: null, hours: buildInitialHours() },
    ]);
  }

  function removeSeasonalHoursEntry(id: string) {
    setSeasonalHours((prev) => prev.filter((entry) => entry.id !== id));
  }

  function updateSeasonalHoursRange(id: string, start: SeasonalHoursEntry["start"], end: SeasonalHoursEntry["end"]) {
    setSeasonalHours((prev) => prev.map((entry) => (entry.id === id ? { ...entry, start, end } : entry)));
  }

  function updateSeasonalHoursTitle(id: string, title: string) {
    setSeasonalHours((prev) => prev.map((entry) => (entry.id === id ? { ...entry, title: title || undefined } : entry)));
  }

  function updateSeasonalHoursGrid(id: string, hours: OpeningHours) {
    setSeasonalHours((prev) => prev.map((entry) => (entry.id === id ? { ...entry, hours } : entry)));
  }

  // Every price tab must be named (the placeholder only shows once the name is cleared),
  // and names must be unique — tabs are grouped by name when saved/read back, so two tabs
  // with the same name would silently merge into one.
  function priceTabsError(): string | undefined {
    if (isEditingResidence) return undefined;
    const names = priceTabs.map((t) => t.product.trim());
    if (names.some((n) => !n)) return "Every price tab needs a name";
    if (new Set(names).size !== names.length) return "Price tab names must be different";
    return undefined;
  }

  function validate(): FieldErrors {
    const errs: FieldErrors = {};
    if (!name.trim()) errs.name = "Attraction name is required";
    const priceTabsMsg = priceTabsError();
    if (priceTabsMsg) errs.priceTabs = priceTabsMsg;
    // A child inherits country/city/coordinates from its parent — only required directly
    // when there's no parent to inherit them from (mirrors the backend rule).
    if (!country && !parentAttractionId) errs.country = "Country is required";
    // Brand-linked attractions aren't required to carry their own types — they fall back
    // to the brand's (see formatAttraction), and the picker is hidden entirely in that
    // case, so there'd be no way to clear this error anyway.
    if (!brandId && selectedTypes.length === 0) errs.types = "Select at least one type";
    if (!isValidUrl(websiteUrl)) errs.websiteUrl = "Enter a valid URL (e.g. https://example.com)";
    // Seasonal hours only ever layer on top of a 24/7 base — anything else would store two
    // competing schedules. Catches data loaded from before this rule existed.
    if (!isEditingResidence && hasSeasonalHours && !is24h) {
      errs.seasonalHours = "Seasonal hours need Opening Hours set to 24/7 — turn on 24/7 or remove the seasonal ranges.";
    }
    return errs;
  }

  function handleSelectParent(attraction: Attraction) {
    setParentAttractionId(attraction._id);
    setParentAttractionName(attraction.name);
  }

  function handleClearParent() {
    setParentAttractionId(null);
    setParentAttractionName(null);
  }

  // Copies the parent attraction's opening hours (incl. seasonal ranges and months) and its
  // price tiers + currency into this form, replacing what's entered here. Nothing is saved
  // until the form is submitted.
  async function handleCopyFromParent() {
    if (!parentAttractionId) return;
    setCopyingFromParent(true);
    setCopyError(null);
    try {
      const parent = (await getAttraction(parentAttractionId, token)) as Attraction;

      const parentHours = hasOpeningHoursData(parent.openingHours)
        ? normalizeOpeningHours(parent.openingHours)
        : buildInitialHours();
      setOpeningHours(parentHours);
      setIs24h(isAllDay24h(parentHours));
      setOpeningMonths(parent.openingMonths?.length ? parent.openingMonths : ALL_MONTHS);
      setYearRound(isYearRound(parent.openingMonths));
      const stamp = Date.now();
      setSeasonalHours((parent.seasonalHours ?? []).map((entry, i) => ({
        id: `copied-${stamp}-${i}`,
        title: entry.title,
        start: entry.start ?? null,
        end: entry.end ?? null,
        hours: normalizeOpeningHours(entry.hours),
      })));

      if (parent.prices?.length) {
        const { tabs, primary } = flatPriceTiersToTabs(parent.prices);
        setPriceTabs(tabs);
        setPrimaryCell(primary);
      } else if (parent.price != null) {
        const { tabs, primary } = flatPriceTiersToTabs([{ label: "Regular", amount: parent.price, isPrimary: true }]);
        setPriceTabs(tabs);
        setPrimaryCell(primary);
      } else {
        const tab = emptyPriceTab();
        setPriceTabs([tab]);
        setPrimaryCell({ tabId: tab.id, rowId: tab.rows[0].id, columnId: tab.columns[0].id });
      }
      setCurrency(parent.currency ?? "USD");
    } catch {
      setCopyError("Couldn't load the parent attraction. Please try again.");
    } finally {
      setCopyingFromParent(false);
    }
  }

  // Picking a brand links it — nothing else here is copied in. Types/food styles/shop
  // styles (like photo/website/notes before them) are left as whatever they already were;
  // a brand-linked attraction with none of its own just shows the brand's live values
  // (formatAttraction's own-value-wins-else-brand fallback), no DB write needed. Copying
  // used to pre-fill these, which meant "the brand's defaults changed" and "this
  // attraction's own types diverged from the brand" were indistinguishable from the stored
  // data alone — and since types/food/shop styles aren't independently editable once
  // brand-linked anyway (see the read-only note replacing that whole section below), there
  // would never be a legitimate reason for an attraction's own copy to exist at all.
  function handleBrandNameChange(value: string) {
    setBrandNameInput(value);
    const match = brandOptions.find((b) => b.name.toLowerCase() === value.trim().toLowerCase());
    setBrandId(match?._id ?? null);
  }

  // Unlinks the brand without touching whatever photo/types/website are currently in the
  // form — those stay exactly as they are, just no longer sourced from (or falling back
  // to) a brand.
  function handleClearBrand() {
    setBrandId(null);
    setBrandNameInput("");
  }

  // The "+" next to the brand picker opens BrandModal in create mode — once saved, select
  // it here immediately rather than leaving the admin to re-find it in the dropdown.
  function handleBrandCreated(newBrand: BrandRecord) {
    setBrandId(newBrand._id);
    setBrandNameInput(newBrand.name);
  }

  function handleBlur(field: keyof FieldErrors) {
    setTouched((prev) => ({ ...prev, [field]: true }));
    const errs = validate();
    setErrors(errs);
  }

  function toggleType(type: string) {
    setSelectedTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]
    );
  }

  // Once a failed submit has shown "Select at least one type", picking a type should
  // clear that error immediately — toggleType only updates selectedTypes, it never
  // re-ran validate(), so the stale message kept showing next to an already-valid
  // selection (confusing: the chip highlighted as selected, the error still saying
  // none were). Only touches the error once the field has actually been touched (i.e.
  // after that first failed submit), matching every other field's touched/blur
  // convention — this doesn't make an error appear before the user ever tried saving.
  useEffect(() => {
    if (!touched.types) return;
    setErrors((prev) => {
      if (selectedTypes.length > 0) {
        if (!prev.types) return prev;
        const { types: _types, ...rest } = prev;
        return rest;
      }
      return prev.types ? prev : { ...prev, types: "Select at least one type" };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTypes]);

  async function handleSave() {
    const allTouched = { name: true, country: true, types: true, websiteUrl: true, priceTabs: true };
    setTouched(allTouched);
    const errs = validate();
    setErrors(errs);
    if (errs.priceTabs) {
      setPriceOpen(true);
      setTimeout(() => document.getElementById("error-price-tabs")?.scrollIntoView({ block: "center" }), 50);
    }
    if (errs.types) {
      // Type lives in a collapsed section; open it and bring the message into view so the
      // missing required field is visible instead of Save doing nothing.
      setTypesOpen(true);
      setTimeout(() => document.getElementById("error-types")?.scrollIntoView({ block: "center" }), 50);
    }
    if (Object.keys(errs).length > 0) return;

    setSaving(true);
    const flatTiers = tabsToFlatPriceTiers(priceTabs, primaryCell);
    const primaryTier = flatTiers.find((t) => t.isPrimary) ?? flatTiers[0];
    const completeSeasonalHours = seasonalHours
      .filter((entry): entry is typeof entry & { start: NonNullable<typeof entry.start>; end: NonNullable<typeof entry.end> } =>
        entry.start != null && entry.end != null)
      .map((entry) => ({ title: entry.title, start: entry.start, end: entry.end, hours: entry.hours }));
    const data: AttractionFormData = {
      name: name.trim(),
      country,
      region: region.trim() || undefined,
      city: city.trim(),
      coordinates,
      types: selectedTypes,
      foodStyles: isDining ? selectedFoodStyles : [],
      shopStyles: isShopping ? selectedShopStyles : [],
      durationValue,
      durationUnit,
      price: primaryTier?.amount ?? null,
      prices: flatTiers.length ? flatTiers : undefined,
      currency,
      openingHours,
      // Once any seasonal-hours entry exists, openingMonths is always stored as year-round
      // (undefined) — it is never restricted to the seasonal entries' own date ranges.
      // "Which months are actually open" is derived from seasonalHours live, for display
      // only (deriveOpeningMonthsFromSeasonalHours), never persisted as a separate
      // restricted value here.
      // [] rather than undefined when there's nothing to store — the edit path (PATCH)
      // only touches a field when it's present in the body at all (see
      // updateAttraction's `if (body.x !== undefined)` checks), and this form always
      // submits the complete object, never a partial patch. undefined here would get
      // dropped by JSON.stringify and silently leave a previous seasonalHours/
      // openingMonths value in place instead of clearing it — reproduced on Musée
      // Jacquemart-André, which kept its old seasonal hours after switching back to a
      // regular schedule. [] is equivalent to undefined for every consumer (isYearRound,
      // and every `?.length` check against seasonalHours), so this is a safe substitute.
      openingMonths: completeSeasonalHours.length
        ? []
        : yearRound ? [] : openingMonths,
      seasonalHours: completeSeasonalHours,
      notes,
      photoUrl,
      // null (not undefined) when unset — same reasoning as openingMonths/seasonalHours
      // above: this form always submits the complete object, and undefined would be
      // dropped by JSON.stringify, silently leaving a previous value in place instead of
      // clearing it (see updateAttraction's `body.photoCrop !== undefined` check).
      photoCrop: photoCrop ?? null,
      websiteUrl: websiteUrl.trim(),
      parentAttractionId,
      brandId,
    };
    await Promise.resolve(onSave(data));
    setSaving(false);
    handleReset();
    onClose();
  }

  function handleRegionChange(val: string) {
    setRegion(val);
    if (regionSearchDebounceRef.current) clearTimeout(regionSearchDebounceRef.current);
    if (!val.trim()) {
      setRegionSuggestions([]);
      return;
    }
    regionSearchDebounceRef.current = setTimeout(async () => {
      setRegionSearching(true);
      try {
        const query = country ? `${val}, ${country}` : val;
        const results = (await searchLocation(query)) as { display_name: string }[];
        setRegionSuggestions(results);
      } catch {
        setRegionSuggestions([]);
      } finally {
        setRegionSearching(false);
      }
    }, 400);
  }

  function handleRegionSuggestionSelect(result: { display_name: string }) {
    const label = result.display_name.split(",").slice(0, 2).join(", ").trim();
    setRegion(label);
    setRegionSuggestions([]);
  }

  function handleCityChange(val: string) {
    setCity(val);
    if (citySearchDebounceRef.current) clearTimeout(citySearchDebounceRef.current);
    if (!val.trim()) {
      setCitySuggestions([]);
      return;
    }
    citySearchDebounceRef.current = setTimeout(async () => {
      setCitySearching(true);
      try {
        const query = country ? `${val}, ${country}` : val;
        const results = (await searchLocation(query)) as { display_name: string }[];
        setCitySuggestions(results);
      } catch {
        setCitySuggestions([]);
      } finally {
        setCitySearching(false);
      }
    }, 400);
  }

  function handleCitySuggestionSelect(result: { display_name: string }) {
    const label = result.display_name.split(",").slice(0, 2).join(", ").trim();
    setCity(label);
    setCitySuggestions([]);
  }

  function handleReset() {
    setName("");
    setCountry(defaultCountry ?? "");
    setRegion("");
    setRegionSuggestions([]);
    setCity("");
    setCitySuggestions([]);
    setCoordinates(null);
    setParentAttractionId(null);
    setParentAttractionName(null);
    setSelectedTypes([]);
    setDurationValue("");
    setDurationUnit("hours");
    {
      const tab = emptyPriceTab();
      setPriceTabs([tab]);
      setPrimaryCell({ tabId: tab.id, rowId: tab.rows[0].id, columnId: tab.columns[0].id });
    }
    setCurrency("USD");
    setOpeningHours(buildInitialHours());
    setOpeningMonths(ALL_MONTHS);
    setYearRound(true);
    setSeasonalHours([]);
    setNotes("");
    setPhotoUrl("");
    setPhotoCrop(undefined);
    setWebsiteUrl("");
    setErrors({});
    setTouched({});
  }

  function handleClose() {
    handleReset();
    onClose();
  }

  // Once any seasonal-hours entry has both dates set, Opening Months is derived from
  // those ranges — the manual Year-round toggle/grid is replaced with a read-only note.
  // Declared before formIsValid: validate() reads hasSeasonalHours, so it must come first.
  const seasonalHoursForMonths = seasonalHours.filter((e) => e.start != null && e.end != null) as
    { start: NonNullable<SeasonalHoursEntry["start"]>; end: NonNullable<SeasonalHoursEntry["end"]>; hours: OpeningHours }[];
  const hasSeasonalHours = seasonalHoursForMonths.length > 0;
  const derivedOpeningMonths = hasSeasonalHours ? deriveOpeningMonthsFromSeasonalHours(seasonalHoursForMonths) : [];

  const formIsValid = Object.keys(validate()).length === 0;

  return (
    <>
    <ModalShell
      isOpen={isOpen}
      onClose={handleClose}
      styles={styles}
      headingId={HEADING_ID}
      initialFocusRef={firstInputRef}
      header={
        <h2 id={HEADING_ID} className={styles.title}>
          <MapPin size={18} aria-hidden="true" className={styles.titleIcon} />
          {isEditMode ? `Edit "${initialData?.name?.trim() || "Attraction"}"` : "New Attraction"}
        </h2>
      }
      footer={
        <>
          <button
            type="button"
            className={styles.cancelBtn}
            onClick={handleClose}
          >
            <X size={15} aria-hidden="true" />
            Cancel
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            onClick={handleSave}
            disabled={saving || (!formIsValid && Object.keys(touched).length > 0)}
            aria-disabled={saving}
          >
            {saving ? (
              <>
                <Loader2 size={15} className={styles.spinner} aria-hidden="true" />
                Saving…
              </>
            ) : (
              <>
                <Check size={15} aria-hidden="true" />
                {isEditMode ? "Save Changes" : "Save Attraction"}
              </>
            )}
          </button>
        </>
      }
    >
      {/* Name — always visible, not collapsible (the one field every save needs). */}
      <div className={styles.field}>
        <label htmlFor="attraction-name" className={styles.labelWithIcon}>
          <Tag size={14} aria-hidden="true" />
          Attraction name{" "}
          <span className={styles.required} aria-hidden="true">*</span>
        </label>
        <input
          ref={firstInputRef}
          id="attraction-name"
          type="text"
          placeholder="e.g. Louvre Museum"
          value={name}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
          onBlur={() => handleBlur("name")}
          className={`${styles.input} ${touched.name && errors.name ? styles.inputError : ""}`}
          aria-required="true"
          aria-describedby={touched.name && errors.name ? "error-name" : undefined}
        />
        {touched.name && errors.name && (
          <p id="error-name" className={styles.errorMsg} role="alert">
            <AlertCircle size={12} aria-hidden="true" />
            {errors.name}
          </p>
        )}
      </div>

      {/* Located inside (parent attraction) — always visible, not collapsible. Only offered
          when there's a token to search with (e.g. not the new-trip inline picker, which
          has no DB-backed country context). */}
      {token && (
        <div className={styles.field}>
          <label className={styles.labelWithIcon}>
            <Building2 size={14} aria-hidden="true" />
            Located inside (optional)
          </label>
          {parentAttractionId && parentAttractionName ? (
            <div className={styles.parentChip}>
              <Building2 size={14} aria-hidden="true" />
              <span className={styles.parentChipName}>{parentAttractionName}</span>
              <button type="button" className={styles.parentChipBtn} onClick={() => setParentPickerOpen(true)}>
                Change
              </button>
              <button type="button" className={styles.parentChipBtn} onClick={handleClearParent}>
                Remove
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={styles.pickParentBtn}
              onClick={() => setParentPickerOpen(true)}
              disabled={!country && !defaultCountry}
              title={!country && !defaultCountry ? "Choose a country first" : undefined}
            >
              <Search size={14} aria-hidden="true" />
              Choose existing attraction…
            </button>
          )}
          {parentAttractionId && (
            <>
              <button
                type="button"
                className={styles.copyParentBtn}
                onClick={handleCopyFromParent}
                disabled={copyingFromParent}
              >
                <Copy size={14} aria-hidden="true" />
                {copyingFromParent ? "Copying…" : "Copy hours & prices from parent"}
              </button>
              {copyError && <p className={styles.errorMsg} role="alert">{copyError}</p>}
            </>
          )}
        </div>
      )}

      {/* Country/City/Location are inherited from the parent once one is picked — a
          nested attraction's place is defined by its parent, not independently. */}
      {!parentAttractionId && (
        <>
          {/* Country — always visible, not collapsible. */}
          <div className={styles.field}>
            <label htmlFor="attraction-country" className={styles.labelWithIcon}>
              <Globe size={14} aria-hidden="true" />
              Country
              {!defaultCountry && <span className={styles.required} aria-hidden="true">*</span>}
            </label>
            {defaultCountry ? (
              <div
                className={styles.readOnlyField}
                aria-label={`Country: ${defaultCountry} (locked to trip destination)`}
              >
                <CountryFlag country={defaultCountry} className={styles.inlineFlag} />{defaultCountry}
              </div>
            ) : (
              <SearchableSelect
                id="attraction-country"
                value={country}
                onChange={setCountry}
                onBlur={() => handleBlur("country")}
                options={COUNTRIES}
                placeholder="Search country…"
                error={touched.country && !!errors.country}
                ariaRequired
                ariaLabel="Country"
                ariaDescribedBy={touched.country && errors.country ? "error-country" : undefined}
              />
            )}
            {touched.country && errors.country && (
              <p id="error-country" className={styles.errorMsg} role="alert">
                <AlertCircle size={12} aria-hidden="true" />
                {errors.country}
              </p>
            )}
          </div>

          {/* Region — always visible, not collapsible. Optional grouping level between
              country and city (e.g. "Black Forest", "US-NY"). Free text, with
              OpenStreetMap-backed suggestions as the user types (same debounced-search
              pattern as LeafletMapWidget's/the Explore measure tool's location search) —
              picking one fills a clean, resolvable label, but typing/leaving arbitrary
              text still works since region has no fixed value set. */}
          <div className={styles.field}>
            <label htmlFor="attraction-region" className={styles.labelWithIcon}>
              <Globe size={14} aria-hidden="true" />
              Region
            </label>
            <div className={mapPickerStyles.searchWrapper}>
              <Search size={14} aria-hidden="true" className={mapPickerStyles.searchIconEl} />
              <input
                id="attraction-region"
                type="text"
                className={mapPickerStyles.searchInput}
                value={region}
                onChange={(e) => handleRegionChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setRegionSuggestions([]); }}
                placeholder="e.g. Black Forest, US-NY"
                autoComplete="off"
                aria-autocomplete="list"
                aria-expanded={regionSuggestions.length > 0}
              />
              {regionSearching && <span className={mapPickerStyles.searchSpinner} aria-label="Searching…" />}
              {regionSuggestions.length > 0 && (
                <ul className={mapPickerStyles.suggestions} role="listbox" aria-label="Region suggestions">
                  {regionSuggestions.map((r, i) => (
                    <li key={i} role="option" aria-selected={false}>
                      <button
                        type="button"
                        className={mapPickerStyles.suggestionItem}
                        onClick={() => handleRegionSuggestionSelect(r)}
                      >
                        {r.display_name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* City — always visible, not collapsible. OpenStreetMap-backed suggestions as
              the user types (same pattern as Region), free text still accepted when
              nothing is picked. */}
          <div className={styles.field}>
            <label htmlFor="attraction-city" className={styles.labelWithIcon}>
              <Building size={14} aria-hidden="true" />
              City
            </label>
            <div className={mapPickerStyles.searchWrapper}>
              <Search size={14} aria-hidden="true" className={mapPickerStyles.searchIconEl} />
              <input
                id="attraction-city"
                type="text"
                className={mapPickerStyles.searchInput}
                value={city}
                onChange={(e) => handleCityChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setCitySuggestions([]); }}
                placeholder="e.g. Paris"
                autoComplete="off"
                aria-autocomplete="list"
                aria-expanded={citySuggestions.length > 0}
                aria-label="City"
              />
              {citySearching && <span className={mapPickerStyles.searchSpinner} aria-label="Searching…" />}
              {citySuggestions.length > 0 && (
                <ul className={mapPickerStyles.suggestions} role="listbox" aria-label="City suggestions">
                  {citySuggestions.map((r, i) => (
                    <li key={i} role="option" aria-selected={false}>
                      <button
                        type="button"
                        className={mapPickerStyles.suggestionItem}
                        onClick={() => handleCitySuggestionSelect(r)}
                      >
                        {r.display_name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* Location — inherited from the parent once one is picked, so there's nothing
              independent to place on a map. */}
          <details className={styles.sectionDetails}>
            <summary className={styles.sectionSummary}>
              <MapPin size={14} aria-hidden="true" />
              Location
            </summary>
            <div className={styles.sectionBody}>
              <div className={styles.field}>
                <MapPicker
                  coordinates={coordinates}
                  onChange={handleCoordinatesChange}
                />
              </div>
            </div>
          </details>
        </>
      )}

      {/* Brand/chain — picking one applies photo/types/website below as defaults (plus
          food/shop styles when relevant), still freely editable afterwards (see
          handleBrandNameChange). The "+" opens BrandModal in create mode for a brand that
          doesn't exist yet and selects it here immediately on save — admins can otherwise
          manage the full list from the Admin page's Brands section. */}
      <div className={styles.field}>
        <label htmlFor="attraction-brand" className={styles.labelWithIcon}>
          <Building2 size={14} aria-hidden="true" />
          Chain / Brand
        </label>
        <div className={styles.brandRow}>
          <SearchableSelect
            id="attraction-brand"
            value={brandNameInput}
            onChange={handleBrandNameChange}
            options={brandOptions.map((b) => b.name)}
            placeholder="Search brands, e.g. Adidas…"
            allowFreeText
            ariaLabel="Brand or chain"
            emptyMessage="No matching brand — managed from the Admin page"
          />
          {brandId && (
            <button type="button" className={styles.parentChipBtn} onClick={handleClearBrand}>
              Remove
            </button>
          )}
          <button
            type="button"
            className={styles.addBrandBtn}
            onClick={() => setAddBrandModalOpen(true)}
            aria-label="Add a new brand"
            title="Add a new brand"
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {addBrandModalOpen && (
        <BrandModal
          isOpen={addBrandModalOpen}
          onClose={() => setAddBrandModalOpen(false)}
          createMode
          onCreated={handleBrandCreated}
        />
      )}

      {/* Type — fully hidden once brand-linked: type/food/shop styles are the brand's own
          defaults and aren't independently viewable or editable here at all, not even as a
          read-only display (remove the brand link to see/change them). */}
      {brandId ? (
        <div className={styles.field}>
          <p className={styles.hint}>
            Type, food styles, and shop styles are set by the linked brand — remove the brand link to view or change them.
          </p>
        </div>
      ) : (
        <details className={styles.sectionDetails} open={typesOpen} onToggle={(e) => setTypesOpen(e.currentTarget.open)}>
          <summary className={styles.sectionSummary}>
            <Layers size={14} aria-hidden="true" />
            Type
            <span className={styles.required} aria-hidden="true">*</span>
          </summary>
          <div className={styles.sectionBody}>
            <div className={styles.field}>
              <span id="types-label" className={styles.srOnly}>Type</span>
              <AttractionTypePicker
                selectedTypes={selectedTypes}
                onToggle={(t) => {
                  toggleType(t);
                  setTouched((prev) => ({ ...prev, types: true }));
                }}
                labelId="types-label"
                errorId={touched.types && errors.types ? "error-types" : undefined}
              />
              {touched.types && errors.types && (
                <p id="error-types" className={styles.errorMsg} role="alert">
                  <AlertCircle size={12} aria-hidden="true" />
                  {errors.types}
                </p>
              )}
            </div>

            {/* Food styles — only for dining-type attractions */}
            {isDining && (
              <div className={styles.field}>
                <span className={styles.labelWithIcon}>
                  <UtensilsCrossed size={14} aria-hidden="true" />
                  Food styles
                </span>
                {foodStyleOptions.length > 0 ? (
                  <div className={styles.foodStyleChips} role="group" aria-label="Food styles">
                    {foodStyleOptions.map((fs) => {
                      const active = selectedFoodStyles.includes(fs.name);
                      return (
                        <button
                          key={fs._id}
                          type="button"
                          className={`${styles.foodStyleChip} ${active ? styles.foodStyleChipActive : ""}`}
                          aria-pressed={active}
                          onClick={() =>
                            setSelectedFoodStyles((prev) =>
                              active ? prev.filter((n) => n !== fs.name) : [...prev, fs.name]
                            )
                          }
                        >
                          {fs.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className={styles.hint}>
                    No food styles defined yet — add some from the Food Styles section in /admin.
                  </p>
                )}
              </div>
            )}

            {/* Shop styles — only for shopping-type attractions */}
            {isShopping && (
              <div className={styles.field}>
                <span className={styles.labelWithIcon}>
                  <ShoppingBag size={14} aria-hidden="true" />
                  Shop styles
                </span>
                {shopStyleOptions.length > 0 ? (
                  <div className={styles.foodStyleChips} role="group" aria-label="Shop styles">
                    {shopStyleOptions.map((ss) => {
                      const active = selectedShopStyles.includes(ss.name);
                      return (
                        <button
                          key={ss._id}
                          type="button"
                          className={`${styles.foodStyleChip} ${active ? styles.foodStyleChipActive : ""}`}
                          aria-pressed={active}
                          onClick={() =>
                            setSelectedShopStyles((prev) =>
                              active ? prev.filter((n) => n !== ss.name) : [...prev, ss.name]
                            )
                          }
                        >
                          {renderTypeIcon(ss.icon, 13)}
                          {ss.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className={styles.hint}>
                    No shop styles defined yet — add some from the Shop Styles section in /admin.
                  </p>
                )}
              </div>
            )}
          </div>
        </details>
      )}

      {/* Opening Hours — omitted for a residence: always treated as open 24/7, no
          per-day pickers needed. Seasonal Hours are only allowed on top of a 24/7 base, so
          while any seasonal range exists this stays on 24/7 and its toggle is locked. */}
      {!isEditingResidence && (
        is24h ? (
          <div className={styles.field}>
            <div className={styles.sectionSummaryStatic}>
              <Clock size={14} aria-hidden="true" />
              Opening Hours
              <button
                type="button"
                role="checkbox"
                aria-checked={is24h}
                className={`${styles.toggle24h} ${styles.toggle24hActive}`}
                onClick={() => handle24hToggle(!is24h)}
                disabled={hasSeasonalHours}
                title={hasSeasonalHours ? "Remove the seasonal ranges to change Opening Hours" : undefined}
              >
                24/7
              </button>
            </div>
          </div>
        ) : (
          <details className={styles.sectionDetails}>
            <summary className={styles.sectionSummary}>
              <Clock size={14} aria-hidden="true" />
              Opening Hours
              <button
                type="button"
                role="checkbox"
                aria-checked={is24h}
                className={styles.toggle24h}
                onClick={(e) => { e.preventDefault(); handle24hToggle(!is24h); }}
                disabled={hasSeasonalHours}
              >
                24/7
              </button>
            </summary>
            <div className={styles.sectionBody}>
              <div className={styles.field}>
                <OpeningHoursGrid value={openingHours} onChange={handleHoursChange} />
              </div>
            </div>
          </details>
        )
      )}

      {/* Opening Months — omitted for a residence: always treated as year-round. When
          Seasonal Hours entries exist, the STORED value is always year-round (see the
          openingMonths line in handleSave) — this helper text is a live, display-only
          preview of which months the seasonal entries actually cover, computed via
          deriveOpeningMonthsFromSeasonalHours, never persisted as its own restricted
          value. */}
      {!isEditingResidence && (
        !hasSeasonalHours && yearRound ? (
          <div className={styles.field}>
            <div className={styles.sectionSummaryStatic}>
              <Calendar size={14} aria-hidden="true" />
              Opening Months
              <button
                type="button"
                role="checkbox"
                aria-checked={yearRound}
                className={`${styles.toggle24h} ${styles.toggle24hActive}`}
                onClick={() => setYearRound(!yearRound)}
              >
                Year-round
              </button>
            </div>
          </div>
        ) : (
          <details className={styles.sectionDetails}>
            <summary className={styles.sectionSummary}>
              <Calendar size={14} aria-hidden="true" />
              Opening Months
              {!hasSeasonalHours && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={yearRound}
                  className={styles.toggle24h}
                  onClick={(e) => { e.preventDefault(); setYearRound(!yearRound); }}
                >
                  Year-round
                </button>
              )}
            </summary>
            <div className={styles.sectionBody}>
              <div className={styles.field}>
                {hasSeasonalHours ? (
                  <p className={styles.helperText}>
                    Derived from your Seasonal Hours ranges below: open {formatOpeningMonthsLabel(derivedOpeningMonths)}.
                  </p>
                ) : (
                  <MonthsGrid value={openingMonths} onChange={setOpeningMonths} />
                )}
              </div>
            </div>
          </details>
        )
      )}

      {/* Seasonal Hours — optional per-date-range overrides on top of the base Opening
          Hours above (e.g. longer summer hours). Omitted for a residence, same as Opening
          Hours/Months. Leaving this empty means Opening Hours applies to every date, all
          year, exactly as before this feature existed. */}
      {!isEditingResidence && (
        <details className={styles.sectionDetails}>
          <summary className={styles.sectionSummary}>
            <Calendar size={14} aria-hidden="true" />
            Seasonal Hours
          </summary>
          <div className={styles.sectionBody}>
            <div className={styles.field}>
              <p className={styles.helperText}>
                {is24h
                  ? "Add a date range with different hours than usual (e.g. summer 9–20, rest of the year 10–18). Leave empty if hours are the same all year."
                  : "Only available when Opening Hours is 24/7 — seasonal ranges layer on top of that base."}
              </p>
              {seasonalHours.map((entry, i) => (
                <div key={entry.id} className={styles.seasonalHoursEntry}>
                  <div className={styles.seasonalHoursEntryHeader}>
                    <span className={styles.seasonalHoursEntryTitle}>Season {i + 1}</span>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      onClick={() => removeSeasonalHoursEntry(entry.id)}
                      aria-label={`Remove season ${i + 1}`}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                  <input
                    type="text"
                    className={styles.input}
                    placeholder="Title (optional) — e.g. Summer / Winter"
                    value={entry.title ?? ""}
                    onChange={(e) => updateSeasonalHoursTitle(entry.id, e.target.value)}
                    aria-label={`Title for season ${i + 1}`}
                  />
                  <SeasonalRangePicker
                    start={entry.start}
                    end={entry.end}
                    onChange={(start, end) => updateSeasonalHoursRange(entry.id, start, end)}
                  />
                  <OpeningHoursGrid
                    value={entry.hours}
                    onChange={(hours) => updateSeasonalHoursGrid(entry.id, hours)}
                  />
                </div>
              ))}
              {is24h && (
                <button type="button" className={styles.addTierBtn} onClick={addSeasonalHoursEntry}>
                  <Plus size={14} aria-hidden="true" />
                  Add seasonal hours
                </button>
              )}
              {errors.seasonalHours && (
                <p className={styles.errorMsg} role="alert">
                  <AlertCircle size={12} aria-hidden="true" />
                  {errors.seasonalHours}
                </p>
              )}
            </div>
          </div>
        </details>
      )}

      {/* Price — omitted for a residence: price is a per-trip stay concern, edited via
          AddResidenceModal within the trip, not here. One shared currency for every tier;
          exactly one tier is the "primary" rate shown wherever a single price is displayed. */}
      {!isEditingResidence && (
        <details className={styles.sectionDetails} open={priceOpen} onToggle={(e) => setPriceOpen(e.currentTarget.open)}>
          <summary className={styles.sectionSummary}>
            <Wallet size={14} aria-hidden="true" />
            Price
          </summary>
          <div className={styles.sectionBody}>
            <div className={styles.field}>
              <div className={styles.priceRow}>
                <CurrencySelect value={currency} onChange={setCurrency} />
              </div>
              <PriceTierEditor
                tabs={priceTabs}
                onChange={setPriceTabs}
                primary={primaryCell}
                onPrimaryChange={setPrimaryCell}
                currency={currency}
              />
              {/* Computed live (not from `errors`) so renaming a tab clears it immediately. */}
              {touched.priceTabs && priceTabsError() && (
                <p id="error-price-tabs" className={styles.errorMsg} role="alert">
                  <AlertCircle size={12} aria-hidden="true" />
                  {priceTabsError()}
                </p>
              )}
            </div>
          </div>
        </details>
      )}

      {/* Duration — omitted for a residence: duration is a per-trip stay concern
          (see AddResidenceModal/IScheduleEntry), not a shared-document one. */}
      {!isEditingResidence && (
        <div className={styles.field}>
          <label htmlFor="attraction-duration" className={styles.labelWithIcon}>
            <Timer size={14} aria-hidden="true" />
            Duration
          </label>
          <div className={styles.durationRow}>
            <input
              id="attraction-duration"
              type="number"
              min="1"
              placeholder="e.g. 2"
              value={durationValue}
              onChange={(e) => setDurationValue(e.target.value)}
              className={styles.durationInput}
              aria-label="Duration value"
            />
            <div className={styles.selectWrapper}>
              <select
                value={durationUnit}
                onChange={(e) => setDurationUnit(e.target.value as DurationUnit)}
                className={styles.durationSelect}
                aria-label="Duration unit"
              >
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
              <ChevronDown
                size={16}
                className={styles.selectIcon}
                aria-hidden="true"
              />
            </div>
          </div>
        </div>
      )}

      {/* Notes / Comments */}
      <details className={styles.sectionDetails}>
        <summary className={styles.sectionSummary}>
          <FileText size={14} aria-hidden="true" />
          Notes
        </summary>
        <div className={styles.sectionBody}>
          <div className={styles.field}>
            <textarea
              id="attraction-notes"
              rows={3}
              placeholder="e.g. Book tickets in advance, best visited in the morning…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className={styles.textarea}
              aria-label="Notes"
            />
          </div>
        </div>
      </details>

      {/* Photo URL */}
      <details className={styles.sectionDetails}>
        <summary className={styles.sectionSummary}>
          <ImageIcon size={14} aria-hidden="true" />
          Photo
        </summary>
        <div className={styles.sectionBody}>
          <CoverImageField
            id="attraction-photo"
            label="Photo URL"
            hideLabel
            value={photoUrl}
            onChange={(v) => { setPhotoUrl(v); setPhotoCrop(undefined); }}
            crop={photoCrop}
            onCropChange={setPhotoCrop}
          />
        </div>
      </details>

      {/* Official website */}
      <div className={styles.field}>
        <label htmlFor="attraction-website" className={styles.labelWithIcon}>
          <Globe size={14} aria-hidden="true" />
          Website
        </label>
        <input
          id="attraction-website"
          type="url"
          placeholder="https://…"
          value={websiteUrl}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setWebsiteUrl(e.target.value)}
          onBlur={() => handleBlur("websiteUrl")}
          className={`${styles.input} ${touched.websiteUrl && errors.websiteUrl ? styles.inputError : ""}`}
          aria-describedby={touched.websiteUrl && errors.websiteUrl ? "error-website" : undefined}
        />
        {touched.websiteUrl && errors.websiteUrl && (
          <p id="error-website" className={styles.errorMsg} role="alert">
            <AlertCircle size={12} aria-hidden="true" />
            {errors.websiteUrl}
          </p>
        )}
      </div>
    </ModalShell>

    {token && (
      <ParentAttractionPicker
        isOpen={parentPickerOpen}
        onClose={() => setParentPickerOpen(false)}
        country={defaultCountry || country}
        token={token}
        excludeAttractionId={editingAttractionId}
        onSelect={handleSelectParent}
      />
    )}
    </>
  );
}
