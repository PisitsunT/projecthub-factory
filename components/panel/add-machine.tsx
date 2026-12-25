"use client";

import { PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { addMachine } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import type { KeyOutcome } from "@/lib/machine-keys";
import { useCan } from "./access";
import { Commands } from "./commands";

const CONFIG_DIR = "~/.config/projecthub-factory";
const RUNNER = `${CONFIG_DIR}/bin/factory-runner`;

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </li>
  );
}

const note = "text-xs text-muted-foreground";

/** Where the factory is, for the commands a new machine runs. */
export type Setup = { downloadUrl: string; panelUrl: string };

/** How to set up a machine wherever it is. The ID it prints makes it someone's and gets it a key of its own. */
export function AddMachine({ setup }: { setup: Setup }) {
  const admin = useCan("admin");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [id, setId] = useState("");
  const [key, setKey] = useState<string>();
  const [pending, startTransition] = useTransition();
  const add = (shared: boolean) =>
    startTransition(async () => {
      const outcome = await addMachine(id, shared).catch((e: unknown): KeyOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) {
        toastManager.add({ type: "error", title: outcome.message });
        return;
      }
      setKey(outcome.key);
      router.refresh();
    });
  const change = (next: boolean) => {
    setOpen(next);
    if (next) return;
    // The key is shown once.
    setKey(undefined);
    setId("");
  };
  return (
    <Dialog open={open} onOpenChange={change}>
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
            <Step title="1. Prepare the machine">
              <p className={note}>
                Install git, the GitHub CLI, Claude Code with PStack and T3 Code, and sign in to GitHub and Claude there. On a server, start T3 with <code className="font-mono">t3 service install</code>. On Windows, run every command below in Git Bash.
              </p>
            </Step>
            <Step title="2. Download the runner">
              <p className={note}>On a Mac or Linux:</p>
              <Commands label="download the runner on Mac or Linux">
                {`curl -fL --create-dirs -o ${RUNNER} ${setup.downloadUrl}/factory-runner-$(uname -s)-$(uname -m)
chmod +x ${RUNNER}`}
              </Commands>
              <p className={note}>On Windows, in Git Bash:</p>
              <Commands label="download the runner on Windows">{`curl -fL --create-dirs -o ${RUNNER}.exe ${setup.downloadUrl}/factory-runner-windows-x64.exe`}</Commands>
            </Step>
            <Step title="3. Copy the GitHub App's key to it">
              <p className={note}>
                From a machine that already runs the factory; ask an admin if you have none. Put the new machine&apos;s sign-in in place of <code className="font-mono">you@host</code>, or carry the file over another safe way. It can write to every repository the App reaches, so use only machines you trust.
              </p>
              <Commands label="copy the GitHub App's key">
                {`ssh you@host 'mkdir -p ${CONFIG_DIR}'
scp ${CONFIG_DIR}/github-app.json you@host:.config/projecthub-factory/
ssh you@host 'chmod 600 ${CONFIG_DIR}/github-app.json'`}
              </Commands>
            </Step>
            <Step title="4. Connect it">
              <p className={note}>On the new machine, run this. It prints the machine ID and waits for a key.</p>
              <Commands label="connect the machine">{`${RUNNER} connect --panel ${setup.panelUrl}`}</Commands>
              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  add(false);
                }}
              >
                <label htmlFor="machine-id" className={note}>
                  Enter the ID to get the key. Your own machine runs your jobs and nobody else sees it{admin ? "; a shared one runs the jobs of everyone without a machine." : "."}
                </label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="machine-id"
                    value={id}
                    onChange={(event) => setId(event.target.value)}
                    placeholder="Machine ID"
                    autoComplete="off"
                    disabled={key !== undefined}
                    className="min-w-0 flex-1 basis-64 font-mono"
                  />
                  <Button type="submit" disabled={pending || key !== undefined || id.trim() === ""}>
                    This is mine
                  </Button>
                  {admin && (
                    <Button type="button" variant="outline" disabled={pending || key !== undefined || id.trim() === ""} onClick={() => add(true)}>
                      Share with everyone
                    </Button>
                  )}
                </div>
              </form>
              {key && (
                <div role="status" className="flex flex-col gap-2">
                  <p className={note}>Paste this key where the machine waits for it. It is shown only now, and works only on that machine.</p>
                  <Commands label="the machine's key">{key}</Commands>
                </div>
              )}
            </Step>
            <Step title="5. Give it the repositories to work in">
              <Commands label="add a repository">{`gh repo clone owner/name ~/name\n${RUNNER} add-repo ~/name`}</Commands>
            </Step>
            <Step title="6. Start the runner">
              <Commands label="start the runner">{`${RUNNER} install`}</Commands>
              <p className={note}>From now on the runner starts by itself: with the machine on Linux, when you sign in on a Mac or Windows.</p>
              <p className={note}>
                To update it later, run <code className="font-mono">{`${RUNNER} update`}</code>.
              </p>
            </Step>
          </ol>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
