import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { fetchReadChains, fetchRegistry, renderTime } from "@/lib/shutdown-data";
import { closingChain, shutdownDescription, shutdownTitle } from "@/lib/shutdown-pages";
import { ShutdownView } from "./ShutdownView";

type Props = { params: Promise<{ chain: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { chain: slug } = await params;
  const chain = closingChain(await fetchRegistry(), slug);
  if (!chain) return {};
  const title = `${shutdownTitle(chain, "en", Date.now())} | WCORE`;
  const description = shutdownDescription(chain, "en");
  const url = `https://wcore.xyz/shutdown/${slug}`;
  return { title, description, alternates: { canonical: url }, openGraph: { title, description, url, type: "article" } };
}

export default async function ShutdownPage({ params }: Props) {
  const { chain: slug } = await params;
  const chain = closingChain(await fetchRegistry(), slug);
  if (!chain) notFound();
  return <ShutdownView chain={chain} read={await fetchReadChains()} now={renderTime()} />;
}
