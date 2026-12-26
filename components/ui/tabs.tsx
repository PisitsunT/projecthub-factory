"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type * as React from "react";
import { cn } from "@/lib/utils";

export const Tabs: typeof TabsPrimitive.Root = TabsPrimitive.Root;

export function TabsList({ className, ...props }: TabsPrimitive.List.Props): React.ReactElement {
  return <TabsPrimitive.List data-slot="tabs-list" className={cn("flex gap-1 border-b", className)} {...props} />;
}

export function TabsTab({ className, ...props }: TabsPrimitive.Tab.Props): React.ReactElement {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-tab"
      className={cn(
        "-mb-px flex h-9 items-center gap-1.5 border-b-2 border-transparent px-2 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-active:border-foreground data-active:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TabsPanel({ className, ...props }: TabsPrimitive.Panel.Props): React.ReactElement {
  return <TabsPrimitive.Panel data-slot="tabs-panel" className={cn("outline-none focus-visible:ring-2 focus-visible:ring-ring", className)} {...props} />;
}
