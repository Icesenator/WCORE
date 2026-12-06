import type { Metadata } from "next";
import { BridgeClient } from "./BridgeClient";

export const metadata: Metadata = {
  title: "Bridge — WCORE",
  description: "Find a way between two chains: third-party bridge quotes and official links.",
};

export default function BridgePage() {
  return <BridgeClient />;
}
