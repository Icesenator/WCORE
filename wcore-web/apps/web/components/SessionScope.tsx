"use client";

import { Fragment, type ReactNode } from "react";
import { sessionScopeKey } from "@/lib/auth-state";
import { useWallet } from "./ConnectButton";

/** Private content belongs to one session: signing out or changing account mounts it afresh, empty. */
export function SessionScope({ children }: { children: ReactNode }) {
  const { address, authStep } = useWallet();
  return <Fragment key={sessionScopeKey(address, authStep)}>{children}</Fragment>;
}
