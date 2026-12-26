"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { issueMachineKey, revokeMachineKey } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow } from "@/db/schema";
import type { KeyOutcome } from "@/lib/machine-keys";
import { Commands } from "./commands";
import { ConfirmButton } from "./people";

/** Gives a machine a new key, shown once, or takes its key away. Only for who may manage the machine. */
export function MachineKey({ machine, keyed }: { machine: MachineRow; keyed: boolean }) {
  const router = useRouter();
  const [key, setKey] = useState<string>();
  const [pending, startTransition] = useTransition();
  const run = (send: (id: string) => Promise<KeyOutcome>) =>
    startTransition(async () => {
      const outcome = await send(machine.id).catch((e: unknown): KeyOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
      setKey(outcome.key);
      router.refresh();
    });
  return (
    <>
      {keyed ? (
        <>
          <ConfirmButton
            label="New key"
            variant="outline"
            title={`Replace the key of ${machine.name}?`}
            description="Its present key stops working at once, and its runner stands still until you give it the new one. Other machines are not affected."
            action="Replace key"
            disabled={pending}
            onConfirm={() => run(issueMachineKey)}
          />
          <ConfirmButton
            label="Revoke key"
            title={`Revoke the key of ${machine.name}?`}
            description="Its runner can't read or change anything in the factory from now on. Jobs it is working on stay with it until it gets a new key. Other machines are not affected."
            action="Revoke key"
            disabled={pending}
            onConfirm={() => run(revokeMachineKey)}
          />
        </>
      ) : (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => run(issueMachineKey)}>
          New key
        </Button>
      )}
      <Dialog open={key !== undefined} onOpenChange={(open) => !open && setKey(undefined)}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Key of {machine.name}</DialogTitle>
            <DialogDescription>It is shown only now, and works only on that machine. Run the command there and paste the key, then restart its runner.</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Commands label="the machine's key">{key ?? ""}</Commands>
              <Commands label="connect the machine">{"~/.config/projecthub-factory/bin/factory-runner connect\n~/.config/projecthub-factory/bin/factory-runner restart"}</Commands>
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
