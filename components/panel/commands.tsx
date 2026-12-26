"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

export function CopyButton({ label, text, className }: { label: string; text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => toastManager.add({ type: "error", title: "The browser didn't allow copying. Select the text instead." }),
    );
  return (
    <Button type="button" size="icon-xs" variant="ghost" className={className} aria-label={`Copy: ${label}`} onClick={copy}>
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** Text to take to a terminal, with a button that copies it. `wrap` for one long line whose end matters. */
export function Commands({ label, wrap, children }: { label: string; wrap?: boolean; children: string }) {
  return (
    <div className="relative rounded-md border bg-muted/50">
      <pre className={cn("p-3 pe-11 font-mono text-xs leading-5", wrap ? "break-words whitespace-pre-wrap" : "overflow-x-auto")}>{children}</pre>
      <CopyButton label={label} text={children} className="absolute end-1.5 top-1.5" />
    </div>
  );
}
