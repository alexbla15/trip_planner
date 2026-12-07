import { Types } from "mongoose";
import { dbConnect } from "@/lib/mongoose";
import { Brand } from "@/models/Brand";

/** Builds a Mongo query matching attractions whose effective types (as `formatAttraction`
 *  resolves them for display) include any of `typeIds`:
 *   - a brand-linked attraction whose brand defines its own types → matched on the brand's types
 *   - any other attraction (no brand, a deleted brand, or a brand without types) → matched on its
 *     own stored types
 *  Keeps server-side type filters consistent with the chips shown on each card. The caller ANDs
 *  this into its own query. */
export async function attractionTypeMatch(typeIds: Types.ObjectId[]): Promise<Record<string, unknown>> {
  await dbConnect();
  const brands = await Brand.find({ types: { $exists: true, $not: { $size: 0 } } }).select("_id types").lean();
  const brandsWithTypes = brands.map((b) => b._id);
  const wanted = new Set(typeIds.map((id) => id.toString()));
  const brandsMatching = brands
    .filter((b) => (b.types ?? []).some((t) => wanted.has(t.toString())))
    .map((b) => b._id);

  return {
    $or: [
      { brandId: { $in: brandsMatching } },
      { brandId: { $nin: brandsWithTypes }, types: { $in: typeIds } },
    ],
  };
}
