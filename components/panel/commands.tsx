"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";

/** Text to take to a terminal, with a button that copies it. */
export function Commands({ label, children }: { label: string; children: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(children).then(
      () => setCopied(true),
      () => toastManager.add({ type: "error", title: "The browser didn't allow copying. Select the text instead." }),
    );
  return (
    <div className="relative rounded-md border bg-muted/50">
      <pre className="overflow-x-auto p-3 pe-11 font-mono text-xs leading-5">{children}</pre>
      <Button type="button" size="icon-xs" variant="ghost" className="absolute end-1.5 top-1.5" aria-label={`Copy: ${label}`} onClick={copy}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}
