"use client";

import { createContext, useContext, type ReactNode } from "react";
import { allows, allowsIn, type Access, type Capability, type ProjectCapability } from "@/lib/auth/roles";

const AccessContext = createContext<Access | null>(null);

const MeContext = createContext("");

export function AccessProvider({ access, me, children }: { access: Access; me: string; children: ReactNode }) {
  return (
    <AccessContext value={access}>
      <MeContext value={me}>{children}</MeContext>
    </AccessContext>
  );
}

/** The viewer's email, as tasks and machines name them. */
export const useMe = () => useContext(MeContext);

export const useAccess = () => useContext(AccessContext);

/** Whether to offer something. Only a hint for the page: the server checks every action again. */
export const useCan = (capability: Capability) => allows(useAccess(), capability);

/** The same for something in one project; null is a repository no project has. */
export const useCanIn = (capability: ProjectCapability, project: string | null | undefined) => allowsIn(useAccess(), capability, project);
