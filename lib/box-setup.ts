import { shellQuote } from "./box-host";
import type { ExecError } from "./exec";
import type { JobHost } from "./host";
import { json, SHIM_DIR, shimFiles, withHooks, withServer, type Json } from "./target-wiring";

// Runner only. What a Box needs before a job can run in it. A Box starts from a bare image, where a
// Modal sandbox starts from the factory's own, so everything the image bakes in is written here, on
// every job: the factory's bundles, its hooks and MCP server, GitHub access, PStack, the playbooks and
// the repo's checkout on its branch. Nothing here needs a regression to reach Upstash: it takes a JobHost.

/** The factory files a box runs; built like the sandbox image's bundles (lib/sandbox.ts IMAGE_BUNDLES), minus the retired budget hook. */
export const BOX_BUNDLES = ["hooks/report.ts", "hooks/secrets.ts", "hooks/verify.ts", "mcp/factory-report.ts"] as const;

/** The home of the user a box runs commands as; spike 6 read it from a live box. */
export const BOX_HOME = "/home/boxuser";

export type BoxPaths = ReturnType<typeof boxPaths>;

/** Where things live in a box, under the home directory of the user commands run as. */
export function boxPaths(home: string) {
  return {
    home,
    factoryRoot: `${home}/projecthub-factory`,
    playbooks: `${home}/projecthub-factory/playbooks`,
    bin: `${home}/.local/bin`,
    repoDir: `${home}/work/repo`,
    runsDir: `${home}/runs`,
    githubToken: `${home}/.config/projecthub-factory/github-token`,
    ingestConfig: `${home}/.config/projecthub-factory/config.json`,
    pstackDir: `${home}/pstack`,
    userSettings: `${home}/.claude/settings.json`,
    userConfig: `${home}/.claude.json`,
  };
}

type HookEntry = { hooks: { async?: boolean }[] };

/**
 * The user's Claude Code settings with the factory's hooks, made synchronous. A headless `claude -p`
 * ends the moment its turn does and takes any hook still running with it, which lost every turn_stop
 * (Stop waits for the transcript to settle). Claude waits for a synchronous hook, a few seconds a turn.
 */
export function boxSettings(existing: Json, factoryRoot: string): Json {
  const settings = withHooks(existing, factoryRoot);
  for (const entries of Object.values((settings.hooks ?? {}) as Record<string, HookEntry[]>)) for (const entry of entries) for (const hook of entry.hooks) if (hook.async) hook.async = false;
  return settings;
}

/** The user's Claude Code state: the factory-report server, onboarding done, and the checkout trusted. Claude marks an untrusted folder's MCP servers unchecked. */
export function boxClaudeState(existing: Json, factoryRoot: string, repoDir: string): Json {
  const state = withServer(existing, factoryRoot);
  const projects = { ...((state.projects as Json | undefined) ?? {}), [repoDir]: { ...(((state.projects as Json | undefined)?.[repoDir] as Json | undefined) ?? {}), hasTrustDialogAccepted: true } };
  return { ...state, hasCompletedOnboarding: true, projects };
}

/** Git asks this for the password: the token file's content, read per call so a refresh is a rewrite. */
export const credentialHelper = (tokenPath: string) => `#!/bin/sh\ntest "$1" = get || exit 0\necho username=x-access-token\necho "password=$(cat ${shellQuote(tokenPath)})"\n`;

/** gh with the token from the file, so neither the box's environment nor its git config ever holds it. */
export const ghWrapper = (tokenPath: string, realGh: string) => `#!/bin/sh\nGH_TOKEN="$(cat ${shellQuote(tokenPath)})" exec ${shellQuote(realGh)} "$@"\n`;

export const verifyWrapper = (factoryRoot: string) => `#!/bin/sh\nexec bun ${shellQuote(`${factoryRoot}/hooks/verify.ts`)} "$@"\n`;

export const prePushHook = (factoryRoot: string) => `#!/bin/sh\nexec bun ${shellQuote(`${factoryRoot}/hooks/secrets.ts`)} --pre-push\n`;

export type BoxSetup = {
  /** Text of each BOX_BUNDLES file. */
  bundles: Record<(typeof BOX_BUNDLES)[number], string>;
  /** Playbooks by path under the playbooks directory: "factory.md", "kinds/feature.md". */
  playbooks: Record<string, string>;
  ingest: { ingestUrl: string; secret: string };
  /** A token for this repo only, never the owner's own. */
  githubToken: string;
  /** owner/name */
  repo: string;
  /** The branch the job's branch is cut from; the repo's default branch when left out. */
  base?: string;
  branch: string;
  pstack: { repo: string; commit: string; plugin: string };
};

const SETUP_TIMEOUT_MS = 300_000;
const quiet = { timeoutMs: 60_000 };

const sh = (host: JobHost, script: string, timeoutMs = 60_000) => host.run("sh", ["-c", script], { timeoutMs });

const readJson = async (host: JobHost, path: string): Promise<Json> => {
  const text = await host.readFile(path);
  return text ? (JSON.parse(text) as Json) : {};
};

const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^[\w./-]+$/;

/**
 * Makes the box ready to run a job on `repo`'s `branch`. Throws, naming the step, when one fails; the
 * caller ends the box then, so a half-made box never runs a job.
 */
export async function setupBox(host: JobHost, setup: BoxSetup): Promise<BoxPaths> {
  if (!GITHUB_REPO.test(setup.repo)) throw new Error(`not an owner/name repo: ${setup.repo}`);
  if (!BRANCH.test(setup.branch)) throw new Error(`not a branch name: ${setup.branch}`);
  if (setup.base !== undefined && !BRANCH.test(setup.base)) throw new Error(`not a branch name: ${setup.base}`);
  const step = async <T>(name: string, work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      throw new Error(`box setup failed at ${name}: ${(error as ExecError).stderr?.trim().split("\n").pop() || (error as Error).message.split("\n")[0]}`);
    }
  };

  const home = (await step("home directory", () => sh(host, 'printf %s "$HOME"', 30_000))).stdout.trim();
  // The run directory the runner reads later is under BOX_HOME; another home would put it somewhere nothing looks.
  if (home !== BOX_HOME) throw new Error(`box setup failed at home directory: the box's home is ${home}, not ${BOX_HOME}`);
  const p = boxPaths(home);

  await step("PStack", () =>
    sh(
      host,
      [
        `git init -q ${shellQuote(p.pstackDir)}`,
        `git -C ${shellQuote(p.pstackDir)} fetch -q --depth 1 https://github.com/${setup.pstack.repo}.git ${setup.pstack.commit}`,
        `git -C ${shellQuote(p.pstackDir)} checkout -q FETCH_HEAD`,
        `claude plugin marketplace add ${shellQuote(p.pstackDir)}`,
        `claude plugin install ${shellQuote(setup.pstack.plugin)}`,
      ].join(" && "),
      SETUP_TIMEOUT_MS,
    ),
  );

  await step("factory files", async () => {
    for (const file of BOX_BUNDLES) await host.writeFile(`${p.factoryRoot}/${file}`, setup.bundles[file]);
    for (const [path, text] of Object.entries(setup.playbooks)) await host.writeFile(`${p.playbooks}/${path}`, text);
    await host.writeFile(p.ingestConfig, JSON.stringify(setup.ingest));
    // The repo commits its own wiring, which runs these shims; without them its factory-report server cannot start.
    for (const [name, text] of Object.entries(shimFiles(p.factoryRoot))) await host.writeFile(`${home}/${SHIM_DIR}/${name}`, text);
  });

  await step("Claude Code settings", async () => {
    await host.writeFile(p.userSettings, json(boxSettings(await readJson(host, p.userSettings), p.factoryRoot)));
    await host.writeFile(p.userConfig, json(boxClaudeState(await readJson(host, p.userConfig), p.factoryRoot, p.repoDir)));
  });

  await step("GitHub access", async () => {
    const realGh = (await sh(host, "command -v gh", 30_000).catch(() => ({ stdout: "" }))).stdout.trim();
    if (!realGh) throw new Error("the box has no gh");
    await host.writeFile(p.githubToken, setup.githubToken);
    await host.writeFile(`${p.bin}/git-credential-factory`, credentialHelper(p.githubToken));
    await host.writeFile(`${p.bin}/gh`, ghWrapper(p.githubToken, realGh));
    await host.writeFile(`${p.bin}/factory-verify`, verifyWrapper(p.factoryRoot));
    await sh(
      host,
      [
        `chmod 600 ${shellQuote(p.githubToken)}`,
        `chmod 755 ${shellQuote(`${p.bin}/git-credential-factory`)} ${shellQuote(`${p.bin}/gh`)} ${shellQuote(`${p.bin}/factory-verify`)}`,
        `git config --global credential.helper ${shellQuote(`${p.bin}/git-credential-factory`)}`,
        "git config --global user.name projecthub-factory",
        "git config --global user.email projecthub-factory@users.noreply.github.com",
        "git config --global init.defaultBranch main",
      ].join(" && "),
      quiet.timeoutMs,
    );
  });

  await step("checkout", async () => {
    await sh(host, `mkdir -p ${shellQuote(`${home}/work`)} && git clone -q ${setup.base ? `--branch ${shellQuote(setup.base)} ` : ""}https://github.com/${setup.repo} ${shellQuote(p.repoDir)} && git -C ${shellQuote(p.repoDir)} checkout -q -b ${shellQuote(setup.branch)}`, SETUP_TIMEOUT_MS);
    await host.writeFile(`${p.repoDir}/.git/hooks/pre-push`, prePushHook(p.factoryRoot));
    await sh(host, `chmod 755 ${shellQuote(`${p.repoDir}/.git/hooks/pre-push`)}`, quiet.timeoutMs);
  });

  return p;
}
