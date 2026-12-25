import type { MetadataRoute } from "next";
import { fetchRegistry } from "@/lib/shutdown-data";
import { closingChains, shutdownSlug } from "@/lib/shutdown-pages";

// Construit a la demande : la compilation ne doit pas dependre de l'API.
export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const chains = closingChains(await fetchRegistry());
  return [
    { url: "https://wcore.xyz/" },
    { url: "https://wcore.xyz/sentinel" },
    ...chains.map((c) => ({ url: `https://wcore.xyz/shutdown/${shutdownSlug(c.chainKey)}`, lastModified: c.lastVerifiedAt })),
  ];
}
