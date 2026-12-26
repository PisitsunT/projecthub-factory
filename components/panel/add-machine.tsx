"use client";

import { PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type ReactNode } from "react";
import { connectMachine } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import type { ConnectOutcome, WaitingMachine } from "@/lib/machine-requests";
import { useCan } from "./access";
import { Commands } from "./commands";

const LIST = "/machines";
const note = "text-xs text-muted-foreground";

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </li>
  );
}

/** Takes the code a machine shows to the page that lets it in, for whoever could not open the link there. */
function CodeForm({ onSent }: { onSent?: () => void }) {
  const router = useRouter();
  const [code, setCode] = useState("");
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        router.push(`${LIST}?${new URLSearchParams({ connect: code.trim() })}`);
        onSent?.();
      }}
    >
      <label htmlFor="machine-code" className={note}>
        If no browser opened there, enter the code it shows.
      </label>
      <div className="flex gap-2">
        <Input id="machine-code" value={code} onChange={(event) => setCode(event.target.value)} placeholder="XXXX-XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} className="w-40 font-mono uppercase" />
        <Button type="submit" variant="outline" disabled={code.trim() === ""}>
          Continue
        </Button>
      </div>
    </form>
  );
}

/** How to set up a machine wherever it is: one command there, and a click here. */
export function AddMachine({ panelUrl }: { panelUrl: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" />}>
        <PlusIcon data-icon="inline-start" />
        Add machine
      </DialogTrigger>
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add machine</DialogTitle>
          <DialogDescription>
            A Mac, a Windows PC or a Linux server, at home, at the office, behind a VPN or rented. It only needs to reach the internet: the runner connects out, and nothing connects to it.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ol className="flex list-inside flex-col gap-6">
            <Step title="1. Run this on the new machine">
              <p className={note}>On Windows, in PowerShell:</p>
              <Commands label="set up a Windows PC">{`irm ${panelUrl}/setup.ps1 | iex`}</Commands>
              <p className={note}>On a Mac or Linux:</p>
              {/* Not `curl | sh`: setup asks questions, so it needs the terminal as its input. */}
              <Commands label="set up a Mac or Linux machine">{`sh -c "$(curl -fsSL ${panelUrl}/setup.sh)"`}</Commands>
              <p className={note}>
                It asks before it installs what is missing (git, the GitHub CLI, Claude Code with PStack, T3 Code), and has you sign in to GitHub and Claude there. If it stops halfway, run it again.
              </p>
            </Step>
            <Step title="2. Let it in">
              <p className={note}>It opens a page of this panel. Check that the page shows the same code as the machine, and say the machine is yours.</p>
              <CodeForm onSent={() => setOpen(false)} />
            </Step>
          </ol>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** A machine that asks to be let in, opened from the link it printed. `waiting` is null when none waits with that code. */
export function ConnectMachine({ waiting }: { waiting: WaitingMachine | null }) {
  const admin = useCan("admin");
  const router = useRouter();
  /** Focused first, so that a stray Enter lets nobody in. */
  const codeRef = useRef<HTMLParagraphElement>(null);
  const [pending, startTransition] = useTransition();
  const connect = (code: string, shared: boolean) =>
    startTransition(async () => {
      const outcome = await connectMachine(code, shared).catch((e: unknown): ConnectOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
      if (outcome.ok) router.replace(outcome.id ? `${LIST}?${new URLSearchParams({ machine: outcome.id })}` : LIST);
      else router.refresh();
    });
  return (
    <Dialog open onOpenChange={(open) => !open && router.replace(LIST)}>
      <DialogPopup className="sm:max-w-md" initialFocus={waiting ? codeRef : undefined}>
        <DialogHeader>
          <DialogTitle>{waiting ? `Connect ${waiting.name}?` : "No machine is waiting"}</DialogTitle>
          <DialogDescription>
            {waiting
              ? "Go on only if you just ran the setup command on this machine, and it shows this same code."
              : "A code works once, for ten minutes. Check it, or run the command on the machine again."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {waiting ? (
            <div className="flex flex-col gap-4">
              <p ref={codeRef} tabIndex={-1} className="rounded-md border outline-none bg-muted/50 py-4 text-center font-mono text-2xl tracking-widest">{waiting.code}</p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">System</dt>
                <dd>{waiting.system}</dd>
                <dt className="text-muted-foreground">Machine ID</dt>
                <dd className="font-mono text-xs leading-5 break-all">{waiting.id}</dd>
              </dl>
              <p className={note}>
                {waiting.already
                  ? `This machine is set up already and stays whose it is.${waiting.keyed ? " Its present key stops working." : ""}`
                  : `Your own machine runs your jobs and nobody else sees it${admin ? "; a shared one runs the jobs of everyone without a machine." : "."}`}
              </p>
            </div>
          ) : (
            <CodeForm />
          )}
        </DialogPanel>
        {waiting && (
          <DialogFooter>
            {!waiting.already && admin && (
              <Button variant="outline" disabled={pending} onClick={() => connect(waiting.code, true)}>
                Share with everyone
              </Button>
            )}
            <Button disabled={pending} onClick={() => connect(waiting.code, false)}>
              {waiting.already ? "Connect" : "This is mine"}
            </Button>
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
