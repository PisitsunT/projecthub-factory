"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { componentName, IMAGE_COMPONENTS, rebuildText, reportedDrift, sandboxLogin, type SandboxReadiness } from "@/lib/machine";
import { Commands } from "./commands";
import { Cmd, Heading, LINK, Note, PlainRow, Rows, TONE_ICON, When, type Tone } from "./settings-parts";

type Check = { tone: Tone; label: string; detail?: ReactNode; command?: string };

const BUILD_IMAGE = "~/.config/projecthub-factory/bin/factory-runner sandbox-image";
const FROM_CHECKOUT = (
  <>
    A runner started from a checkout uses <Cmd>bun scripts/sandbox-image.ts</Cmd>.
  </>
);

const imageSummary = (info: NonNullable<SandboxReadiness["imageInfo"]>) => {
  const versions = { t3: info.t3Version, ...info.versions };
  return IMAGE_COMPONENTS.flatMap((c) => (versions[c] ? [`${componentName(c)} ${versions[c]}`] : [])).join(" · ");
};

function imageCheck({ image, imageInfo, imageBuild, ...rest }: SandboxReadiness, machine: string): Check {
  if (!image) return { tone: "missing", label: "No sandbox image yet", detail: <>Run this on {machine}. It takes a few minutes. {FROM_CHECKOUT}</>, command: BUILD_IMAGE };
  const drift = reportedDrift({ image, imageInfo, ...rest });
  if (drift.length === 0) {
    return {
      tone: "ok",
      label: "Sandbox image",
      detail: imageInfo && (
        <>
          Built <When date={new Date(imageInfo.builtAt)} /> · {imageSummary(imageInfo)} · factory <span className="font-mono text-xs">{imageInfo.factoryCommit.slice(0, 7)}</span>
        </>
      ),
    };
  }
  if (imageBuild?.state === "building") {
    return {
      tone: "warn",
      label: "The sandbox image is being rebuilt",
      detail: (
        <>
          Since <When date={new Date(imageBuild.startedAt)} /> · {imageBuild.reason}. Cloud jobs start once it is done.
        </>
      ),
    };
  }
  if (imageBuild?.state === "failed") {
    return {
      tone: "missing",
      label: "The sandbox image could not be rebuilt",
      detail: (
        <>
          <When date={new Date(imageBuild.at)} /> · {imageBuild.error}. The runner tries again in an hour. To retry now, run this on {machine}. {FROM_CHECKOUT}
        </>
      ),
      command: BUILD_IMAGE,
    };
  }
  return {
    tone: "missing",
    label: "The sandbox image is outdated",
    detail: (
      <>
        {rebuildText(drift)}. The runner starts on it by itself within minutes. To build it by hand, run this on {machine}. {FROM_CHECKOUT}
      </>
    ),
    command: BUILD_IMAGE,
  };
}

function codexCheck(readiness: SandboxReadiness, machine: string): Check {
  const { codexSlots, claude } = readiness;
  const unusable = readiness.codexSlotsUnusable ?? 0;
  const label = `${codexSlots === 0 ? "No" : codexSlots} Codex ${codexSlots === 1 ? "login" : "logins"}${unusable > 0 ? `, ${unusable} that no longer ${unusable === 1 ? "works" : "work"}` : ""}`;
  if (codexSlots > 0 && unusable === 0) return { tone: "ok", label, detail: codexSlots === 1 ? "One Codex job at a time." : `${codexSlots} Codex jobs at a time.` };
  const folder = `~/.codex-factory-${codexSlots + unusable + 1}`;
  return {
    tone: sandboxLogin(readiness) ? "warn" : "missing",
    label,
    detail: (
      <>
        {codexSlots === 0 && claude && "Codex jobs wait for one; Claude Code jobs need none. "}
        {unusable > 0 && "Log in again in the folder that stopped working, or add another. "}
        To add one, run this in a bash or zsh terminal on {machine}, then list the folder under <Cmd>factory.sandbox.codexSlots</Cmd> in the runner&apos;s config.json.
      </>
    ),
    command: `mkdir -p ${folder} && CODEX_HOME=${folder} codex login --device-auth`,
  };
}

/** What a machine reports about starting cloud sandboxes: booleans, counts and the image's version, never a credential. */
export function sandboxChecks(readiness: SandboxReadiness, machine: string): Check[] {
  return [
    readiness.modal
      ? { tone: "ok", label: "Modal token", detail: `The runner on ${machine} can start sandboxes.` }
      : { tone: "missing", label: "No Modal token", detail: `Run this on ${machine} and sign in to Modal.`, command: "uv tool install modal\nmodal token new" },
    imageCheck(readiness, machine),
    readiness.claude
      ? { tone: "ok", label: "Claude token" }
      : {
          tone: "warn",
          label: "No Claude token",
          detail: (
            <>
              Claude Code jobs would run on Codex instead. Run this on {machine}, add the token as <Cmd>CLAUDE_CODE_OAUTH_TOKEN</Cmd> to{" "}
              <Cmd>~/.config/projecthub-factory/.env.local</Cmd> there, and restart the runner.
            </>
          ),
          command: "claude setup-token",
        },
    codexCheck(readiness, machine),
  ];
}

export function CloudSection({ checks, maxParallel, isDefault, teamHref }: { checks: readonly Check[] | null; maxParallel: number | undefined; isDefault: boolean; teamHref: string }) {
  return (
    <>
      <Heading title="Cloud sandboxes">
        A sandbox of its own for each job, instead of a machine.
        {maxParallel !== undefined && ` At most ${maxParallel} run at once.`}
      </Heading>
      {checks ? (
        <Rows>
          {checks.map((check) => (
            <div key={check.label} className="flex gap-2.5 py-3 text-sm">
              {TONE_ICON[check.tone]}
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="font-medium">{check.label}</span>
                {check.detail && <span className="text-pretty break-words text-muted-foreground">{check.detail}</span>}
                {check.command && (
                  <div className="mt-1">
                    <Commands label={check.label} wrap>
                      {check.command}
                    </Commands>
                  </div>
                )}
              </div>
            </div>
          ))}
        </Rows>
      ) : (
        <Rows>
          <PlainRow title={<Note>No machine that is online reports its cloud sandboxes</Note>} hint="Runners report them when they start and every few minutes. Cloud jobs wait until one is ready." />
        </Rows>
      )}
      <p className="text-sm text-pretty text-muted-foreground">
        {isDefault ? "New jobs run here by default. " : "New jobs don't run here by default. "}
        <Link href={teamHref} scroll={false} className={LINK}>
          Change that
        </Link>
        {maxParallel !== undefined && (
          <>
            . How many run at once is <Cmd>factory.sandbox.maxParallel</Cmd> in the runner&apos;s config.json, and each also counts against the machine&apos;s Jobs at once on the Machines page
          </>
        )}
        .
      </p>
    </>
  );
}
