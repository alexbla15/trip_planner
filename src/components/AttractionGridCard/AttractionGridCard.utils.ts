/** Pixel width requested for grid-card photos. Cards render at ~220px (≈440px on 2x
 *  screens), so 480px is sharp without downloading the multi-megabyte originals. */
export const GRID_CARD_PHOTO_WIDTH_PX = 480;

/** Wikimedia Commons `Special:FilePath` links (how most attraction photos are stored) return
 *  the full-size original by default — the Explore grid pulled ~40 MB for one page of cards.
 *  Adding `width` makes Commons serve a resized copy instead. Other URLs are returned unchanged. */
export function toGridCardPhotoUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== "commons.wikimedia.org" || !parsed.pathname.startsWith("/wiki/Special:FilePath/")) {
    return url;
  }
  parsed.searchParams.set("width", String(GRID_CARD_PHOTO_WIDTH_PX));
  return parsed.toString();
}
