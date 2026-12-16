import { Suspense } from "react";
import { getCoverageStats } from "@/lib/coverage";
import { HomeHero } from "./HomeHero";
import { HomePageClient } from "./HomePageClient";

export default function HomePage() {
  const coverage = getCoverageStats();
  return (
    <main className="mx-auto min-h-screen w-full px-4 py-6 sm:px-6 sm:py-8">
      <HomeHero coverage={coverage} />
      <Suspense fallback={null}>
        <HomePageClient coverage={coverage} />
      </Suspense>
    </main>
  );
}
