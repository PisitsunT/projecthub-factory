"use client";

import { createContext, useContext, type ReactNode } from "react";
import { allows, type Access, type Capability } from "@/lib/auth/roles";

const AccessContext = createContext<Access | null>(null);

export function AccessProvider({ access, children }: { access: Access; children: ReactNode }) {
  return <AccessContext value={access}>{children}</AccessContext>;
}

export const useAccess = () => useContext(AccessContext);

/** Whether to offer something. Only a hint for the page: the server checks every action again. */
export const useCan = (capability: Capability) => allows(useAccess(), capability);
