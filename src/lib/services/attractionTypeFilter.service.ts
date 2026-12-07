import { Types } from "mongoose";
import { dbConnect } from "@/lib/mongoose";
import { Brand } from "@/models/Brand";

/** The attraction fields a brand can supply defaults for — each one follows the brand when the
 *  brand defines its own values (see `formatAttraction` in `models/Attraction.ts`). */
export type BrandSuppliedField = "types" | "foodStyles" | "shopStyles";

/** Builds a Mongo query matching attractions whose effective `field` values (as
 *  `formatAttraction` resolves them for display) include any of `ids`:
 *   - a brand-linked attraction whose brand defines its own values → matched on the brand's values
 *   - any other attraction (no brand, a deleted brand, or a brand without values) → matched on its
 *     own stored values
 *  Keeps server-side filters consistent with the chips shown on each card. The caller ANDs this
 *  into its own query. */
export async function attractionFieldMatch(
  field: BrandSuppliedField,
  ids: Types.ObjectId[],
): Promise<Record<string, unknown>> {
  await dbConnect();
  const brands = await Brand.find({ [field]: { $exists: true, $not: { $size: 0 } } })
    .select(`_id ${field}`)
    .lean();
  const brandsWithValues = brands.map((b) => b._id);
  const wanted = new Set(ids.map((id) => id.toString()));
  const brandsMatching = brands
    .filter((b) => ((b[field] as Types.ObjectId[] | undefined) ?? []).some((v) => wanted.has(v.toString())))
    .map((b) => b._id);

  return {
    $or: [
      { brandId: { $in: brandsMatching } },
      { brandId: { $nin: brandsWithValues }, [field]: { $in: ids } },
    ],
  };
}
