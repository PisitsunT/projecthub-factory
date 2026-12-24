"use client";

import { CheckIcon, CopyIcon, PlusIcon } from "lucide-react";
import { useState, useTransition, type ReactNode } from "react";
import { claimMachine, shareMachine } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import type { MachineOutcome } from "@/lib/machine-owner";
import { useCan } from "./access";

const CONFIG_DIR = "~/.config/projecthub-factory";

function Commands({ label, children }: { label: string; children: string }) {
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

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </li>
  );
}

const note = "text-xs text-muted-foreground";

/** How to set up a machine wherever it is, then whose it is, by the ID its installer prints. */
export function AddMachine({ repoUrl }: { repoUrl: string }) {
  const admin = useCan("admin");
  const [open, setOpen] = useState(false);
  const [id, setId] = useState("");
  const [pending, startTransition] = useTransition();
  const run = (send: (id: string) => Promise<MachineOutcome>) =>
    startTransition(async () => {
      const outcome = await send(id.trim()).catch((e: unknown): MachineOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
      if (!outcome.ok) return;
      setId("");
      setOpen(false);
    });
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
            <Step title="1. Prepare the machine">
              <p className={note}>
                Install Bun, git, the GitHub CLI, Claude Code and T3 Code, and sign in to GitHub and Claude there. On a server, start T3 with <code className="font-mono">t3 service install</code>. On Windows, run every command below in Git Bash.
              </p>
            </Step>
            <Step title="2. Get the factory on it">
              <Commands label="get the factory">{`git clone ${repoUrl} ~/projecthub-factory\ncd ~/projecthub-factory && bun install`}</Commands>
            </Step>
            <Step title="3. Copy the factory's keys to it">
              <p className={note}>
                From the factory folder of a machine that already runs it; ask an owner if you have none. Put the new machine&apos;s sign-in in place of <code className="font-mono">you@host</code>, or carry the three files over another safe way. They open the whole factory, so use only machines you trust.
              </p>
              <Commands label="copy the keys">
                {`ssh you@host 'mkdir -p ${CONFIG_DIR}'
scp .env.local you@host:projecthub-factory/
scp ${CONFIG_DIR}/github-app.json you@host:.config/projecthub-factory/
jq 'del(.factory.repos, .factory.machineId, .factory.t3StatePath)' ${CONFIG_DIR}/config.json |
  ssh you@host 'cat > ${CONFIG_DIR}/config.json'
ssh you@host 'chmod 600 projecthub-factory/.env.local ${CONFIG_DIR}/*.json'`}
              </Commands>
              <p className={note}>
                With Tailscale on both machines, the commands above work with the machine&apos;s Tailscale name as <code className="font-mono">host</code>. Without SSH, send the files with Taildrop: turn on Send Files in the Tailscale admin console, and sign both machines in as the same person, without tags.
              </p>
              <Commands label="send the keys with Tailscale">
                {`tailscale file cp --name=factory.env .env.local new-machine:
tailscale file cp --name=factory-app.json ${CONFIG_DIR}/github-app.json new-machine:
jq 'del(.factory.repos, .factory.machineId, .factory.t3StatePath)' ${CONFIG_DIR}/config.json |
  tailscale file cp --name=factory-config.json - new-machine:`}
              </Commands>
              <p className={note}>
                Then put them in place on the new machine. A Mac or Windows PC receives them in Downloads by itself, so leave out the <code className="font-mono">sudo</code> lines there.
              </p>
              <Commands label="receive the keys with Tailscale">
                {`mkdir -p ~/Downloads ${CONFIG_DIR}
sudo tailscale file get ~/Downloads
sudo chown "$USER" ~/Downloads/factory.env ~/Downloads/factory-*.json
mv ~/Downloads/factory.env ~/projecthub-factory/.env.local
mv ~/Downloads/factory-app.json ${CONFIG_DIR}/github-app.json
mv ~/Downloads/factory-config.json ${CONFIG_DIR}/config.json
chmod 600 ~/projecthub-factory/.env.local ${CONFIG_DIR}/*.json`}
              </Commands>
            </Step>
            <Step title="4. Give it the repositories to work in">
              <Commands label="add a repository">{`gh repo clone owner/name ~/name\nbun scripts/install-target.ts ~/name`}</Commands>
            </Step>
            <Step title="5. Start the runner">
              <Commands label="start the runner">bun scripts/install-runner.ts</Commands>
              <p className={note}>This prints the machine ID. From now on the runner starts by itself: with the machine on Linux, when you sign in on a Mac or Windows.</p>
            </Step>
            <Step title="6. Say whose it is">
              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  run(claimMachine);
                }}
              >
                <label htmlFor="machine-id" className={note}>
                  Machine ID. Your own machine runs your jobs and nobody else sees it{admin ? "; a shared one runs the jobs of everyone without a machine." : "."}
                </label>
                <div className="flex flex-wrap gap-2">
                  <Input id="machine-id" value={id} onChange={(event) => setId(event.target.value)} placeholder="Machine ID" autoComplete="off" className="min-w-0 flex-1 basis-64 font-mono" />
                  <Button type="submit" disabled={pending || id.trim() === ""}>
                    This is mine
                  </Button>
                  {admin && (
                    <Button type="button" variant="outline" disabled={pending || id.trim() === ""} onClick={() => run((machine) => shareMachine(machine, true))}>
                      Share with everyone
                    </Button>
                  )}
                </div>
              </form>
            </Step>
          </ol>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
