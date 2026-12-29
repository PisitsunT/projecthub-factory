"use client";

import { uninstallRunner } from "@/app/actions/personal";
import type { MachineRow } from "@/db/schema";
import { Commands } from "./commands";
import { plural } from "./list-page";
import { ConfirmButton, useTeamAction } from "./people";

export type UninstallState = "asked" | "done" | null;

const PROGRAM = "~/.config/projecthub-factory/bin/factory-runner";

/** Uninstalls the machine's runner from here, or says how to do it there. Only for who may manage the machine. */
export function MachineUninstall({ machine, state, online, inFlight }: { machine: MachineRow; state: UninstallState; online: boolean | null; inFlight: number }) {
  const { pending, run } = useTeamAction();
  if (state === "done") {
    return (
      <div className="flex flex-col gap-3 rounded-lg border p-3 text-sm">
        <div>
          <p>Uninstalled</p>
          <p className="text-pretty text-muted-foreground">It runs no jobs. Its settings and key are still there, so this brings it back:</p>
        </div>
        <Commands label="install the runner">{`${PROGRAM} install`}</Commands>
      </div>
    );
  }
  if (online === false) {
    return (
      <div className="flex flex-col gap-3 rounded-lg border p-3 text-sm">
        <p className="text-pretty text-muted-foreground">It is offline, so it can&apos;t be uninstalled from here. Run this on it:</p>
        <Commands label="uninstall the runner">{`${PROGRAM} uninstall`}</Commands>
      </div>
    );
  }
  const jobs = inFlight > 0 ? ` ${plural(inFlight, "job", "jobs")} it holds now ${inFlight === 1 ? "stays" : "stay"} with it and ${inFlight === 1 ? "is" : "are"} not followed any more.` : "";
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
      <div className="min-w-0 flex-1 basis-40 text-sm">
        <p>{state === "asked" ? "Uninstalling" : "Installed"}</p>
        <p className="text-pretty text-muted-foreground">{state === "asked" ? "Its runner stops within a few minutes, after what it is doing now." : "It starts with the machine and takes jobs."}</p>
      </div>
      {state === null && (
        <ConfirmButton
          label="Uninstall runner"
          title={`Uninstall the runner of ${machine.name}?`}
          description={`It stops and no longer starts with the machine, so the machine runs no more jobs.${jobs} Its settings, key and repositories stay there. To bring it back you need a terminal on that machine.`}
          action="Uninstall"
          disabled={pending || online === null}
          onConfirm={() => run(() => uninstallRunner(machine.id))}
        />
      )}
    </div>
  );
}
