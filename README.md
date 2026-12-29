# projecthub-factory

A software factory that turns tasks into pull requests while you watch.

You write a task on the panel's Board, send one from Slack, or, with Linear connected, label an issue there. A runner on your Mac, Windows PC or Linux machine picks it up within seconds and starts a [T3 Code](https://github.com/pingdotgg/t3code) thread for it on its own branch, `factory/<issue>`, either on the Mac itself or in its own [Modal](https://modal.com) sandbox in the cloud. The thread runs a harness (Claude Code, Codex, or another agent T3 offers, such as Cursor) with PStack, and works the issue on its own: triage, investigation, implementation, verification, and a pull request. Every stage, subagent, model and dollar spent streams live to a web panel, and Slack tells you when something needs you. When the agent needs a decision, it asks in the panel's Inbox (and on the Linear issue the job came from) and continues once you reply.

When the PR is ready, the agent reports whether it is confident it built what the issue asked for. In repos you switch to **Merge when confident**, the factory merges every PR the agent is confident about and that clears the hard limits (green checks, no conflicts, no open Bugbot findings, no secret in the diff, checks verified at the PR head), and reverts a merge that turns main red. Everything else is handed to you to review and merge from the panel, Slack or GitHub ([Merge decisions](docs/operations.md#merge-decisions)).

![The whole factory: sources, Neon, your Mac, Modal, Vercel and GitHub, with the numbered path one ticket takes](docs/images/factory-diagram.jpg)

The pieces:

- **Panel** (`app/`, `components/`): a Next.js app on Vercel. Its **Jobs** page shows every job as a board or a list (the header's Board/List switch; the panel remembers your pick), with each run's timeline and cost in a side panel you can expand to full view. Both have four groups: **Backlog**, **Working**, **Needs you** and **Finished** (the 10 newest until **Show all**). A working card shows its stage as a step bar, and one that needs you says why. Search and filter by whose they are, project or repository; cards slide as they change group, and H J K L move between them. **Inbox** lists what needs you: questions, PRs to review, failures. The panel files jobs and approves merges. Only the people you add can sign in, and each sees the work of the projects they are on.
- **Ingest Function** (`functions/ingest/`): a Neon Function that receives the Linear and GitHub webhooks and the reporter's events, and writes them to Postgres.
- **Runner** (`runner/`): a background service on your Mac, run by launchd. It comes as one program, `factory-runner` ([More machines](#more-machines)), or runs with Bun from a checkout. It is the only part that touches T3, git and the GitHub API, starts and hibernates the Modal sandboxes, and makes every merge.
- **Slack app** (`app/api/slack/`, optional): notifications, buttons to answer, merge or request changes, and `/factory` to file jobs. It runs on Vercel with the panel; each person connects their own Slack account, hears about their own jobs and can do from Slack what they can do in the panel.
- **Reporter** (`hooks/`, `mcp/`): Claude Code hooks and a small MCP server, installed into each target repo. They send the run's progress to the ingest Function.
- **Playbook** (`playbooks/factory.md`): the instructions every factory thread follows. It extends PStack's bug-fix and feature playbooks.

## What you need

Accounts:

- **GitHub**, for the target repo and a GitHub App the setup creates for you.
- **Neon**, for Postgres, Auth, Realtime and the ingest Function.
- **Vercel**, for the panel.
- Optional: **Linear**, to take labeled issues too, **Modal**, to run jobs in cloud sandboxes ([Running jobs in Modal sandboxes](#running-jobs-in-modal-sandboxes)), and **Slack**, for notifications and acting from Slack ([Connecting Slack](#connecting-slack)).

On the Mac, Windows PC or Linux machine that runs the factory (this README says Mac; [On Windows](#on-windows) and [On Linux](#on-linux) list what differs):

- macOS, where the runner installs as a launchd agent and identifies the Mac by its hardware UUID, Windows 10 or 11 with [Git for Windows](https://gitforwindows.org), or Linux with systemd.
- [Bun](https://bun.sh), git, and the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`). Threads push branches and open PRs with your own git and `gh` credentials.
- Claude Code with the PStack plugin installed.
- T3 Code, running, with its `t3` command line tool. The installer looks for it at `~/.t3/bin/t3`, then on your `PATH`, or you can set `T3CODE_CLI_PATH`.
- The `neon` CLI, signed in, and the `vercel` CLI.
- `jq` and `openssl`, used by a few commands below.

That is the machine you set the factory up on, which runs it from a checkout. A further machine needs no Bun, no clone, and neither the `neon` nor the `vercel` CLI ([More machines](#more-machines)).

## Install

These steps set up one factory: one Neon project, one panel, and one Mac running the runner. Do them in order. Several steps depend on values an earlier step creates.

### 1. Clone the factory

```sh
git clone https://github.com/<you>/projecthub-factory.git ~/code/projecthub-factory
cd ~/code/projecthub-factory
bun install
```

Fork the repo first if you want Vercel to deploy your copy. This checkout is the **live checkout**. The runner, and the hooks installed into your target repos, run code straight from this path. Keep it on `main` and don't move it. Do development work in a separate clone or worktree.

### 2. Change the two values tied to the original setup

- `scripts/setup-github-app.ts`: change the manifest's `name` (`projecthub-factory-pisitsunt`) and `url`. GitHub App names are unique across GitHub, so you need your own, such as `projecthub-factory-<you>`.
- `lib/migrate-guard.ts`: `PRODUCTION_ENDPOINTS` names the production database endpoint, so a preview build can never migrate production. You fill it in at step 4.

### 3. Prepare Linear (optional)

Skip this step, and step 7, to work from the Board alone. You can turn Linear on later. In the Linear team you want the factory to work in:

- Note the team key, the prefix of its issue ids. The defaults assume `FAC`.
- Make sure the team has the workflow states **Todo**, **In Progress**, **In Review** and **Done**. The factory moves issues between them by name.
- Create a label named `factory`. Only issues with this label in an unstarted state (such as Todo) are picked up.
- Create a personal API key under Settings → Security & access.

If your team key or label differs, set them in every place listed under [Settings](#settings).

Linear is on where its keys are: add `LINEAR_WEBHOOK_SECRET=$(openssl rand -hex 32)`, `LINEAR_API_KEY`, `FACTORY_TEAM_KEY` and `FACTORY_LABEL` to `.env.local` in step 4, and `linearApiKey` and `factory: {teamKey, label}` to the runner's config in step 5.

### 4. Create the Neon backend

Create a project, link this checkout to it, and turn on Realtime for `main`:

```sh
neon projects create --name projecthub-factory
neon init --no-agent-setup      # links this directory to the project; writes .neon
neon realtime enable --branch main --allowed-origin '*'
```

Create `.env.local` with the secrets you choose yourself:

```sh
cat > .env.local <<EOF
FACTORY_INGEST_SECRET=$(openssl rand -hex 32)
NEON_AUTH_COOKIE_SECRET=$(openssl rand -base64 32)
FACTORY_ADMIN_EMAILS=you@example.com
FACTORY_PANEL_URL=https://<your panel domain>
EOF
chmod 600 .env.local
```

`FACTORY_ADMIN_EMAILS` takes several addresses separated by commas; each is an admin, who can do everything in the panel. A factory set up with its older name, `FACTORY_OWNER_EMAILS`, needs no change. Add other admins on the panel's **Team** page. For everyone else make a project of one or more repositories on **Projects** and add them there as [owners, members or viewers](docs/operations.md#team). `FACTORY_PANEL_URL` is the domain step 8 gives you; links to tasks, in pull requests and Slack, start with it.

Deploy `neon.ts` to `main`, which turns on Neon Auth and deploys the ingest Function. The GitHub App doesn't exist yet, so pass a placeholder for its webhook secret. Step 6 replaces it.

```sh
GITHUB_APP_WEBHOOK_SECRET=pending neon deploy --branch main --env .env.local --no-env-pull
```

Pull the values Neon generated (connection strings, Auth, Realtime, and the Function's URL), then create the tables:

```sh
neon env pull --branch main
echo "NEXT_PUBLIC_NEON_REALTIME_URL=$(grep '^NEON_REALTIME_URL=' .env.local | cut -d= -f2-)" >> .env.local
bun run db:migrate
```

`.env.local` now also holds `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `NEON_AUTH_BASE_URL`, `NEON_REALTIME_URL`, `NEON_REALTIME_SECRET` and `NEON_FUNCTION_INGEST_BASE_URL`.

Finally, put the production endpoint id into `PRODUCTION_ENDPOINTS` in `lib/migrate-guard.ts`. It is the `ep-…` part of the host in `DATABASE_URL`, without `-pooler`.

### 5. Write the runner's config

The runner and the reporter read `~/.config/projecthub-factory/config.json`:

```sh
mkdir -p ~/.config/projecthub-factory
set -a; source .env.local; set +a
jq -n --arg url "$NEON_FUNCTION_INGEST_BASE_URL/ingest" --arg secret "$FACTORY_INGEST_SECRET" \
  '{ingestUrl: $url, secret: $secret}' \
  > ~/.config/projecthub-factory/config.json
chmod 600 ~/.config/projecthub-factory/config.json
```

[Connecting the machine](#connect-the-machine) in step 9 replaces `secret` with one of the machine's own. [Settings](#settings) lists the optional limits you can add under `factory`.

### 6. Create the GitHub App

The runner reads and merges PRs as a GitHub App, not as your `gh` login:

```sh
bun scripts/setup-github-app.ts
```

A browser page opens and sends the app manifest to GitHub. Click **Create GitHub App**, pick the repos the factory may work in, and click **Install**. The script saves the app's id, private key and webhook secret to `~/.config/projecthub-factory/github-app.json` (mode 600). You can add repos to the installation later in GitHub's app settings.

Now give the ingest Function the real webhook secret:

```sh
neon functions deploy ingest --branch main --src functions/ingest/index.ts \
  --env GITHUB_APP_WEBHOOK_SECRET="$(jq -r .webhook_secret ~/.config/projecthub-factory/github-app.json)"
```

### 7. Create the Linear webhook (only with Linear)

```sh
bun scripts/install-webhooks.ts
```

This registers a webhook on your team (Issue and Comment events) that points at the ingest Function, and records its id in the config. Running it again reuses the existing webhook.

### 8. Deploy the panel

Import the repo into Vercel as a Next.js project. `vercel.json` already sets the build command (migration guard, then migrations, then build) and the region. Then:

- Add these environment variables for Production. Mark the secrets as Sensitive.
  - `DATABASE_URL`, `DATABASE_URL_UNPOOLED`
  - `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET`
  - `NEON_REALTIME_URL`, `NEXT_PUBLIC_NEON_REALTIME_URL`, `NEON_REALTIME_SECRET`
  - `FACTORY_ADMIN_EMAILS` and `FACTORY_PANEL_URL`
  - `NEON_FUNCTION_INGEST_BASE_URL`, which a machine learns where to report from when you connect it
  - `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`, from `~/.config/projecthub-factory/github-app.json`, so **Add repository** can list the repos the App reaches and a machine without that file gets its GitHub tokens from the panel
  - With Linear: `LINEAR_API_KEY`, so answers from the panel reach the issue, and `FACTORY_TEAM_KEY` and `FACTORY_LABEL` if they differ from `FAC` and `factory`
  - Optional: `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`, so you can paste a repo's secrets in the panel instead of running a command on the Mac
  - Optional: `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` ([Connecting Slack](#connecting-slack))
- Set the Ignored Build Step to `[ -z "$DATABASE_URL" ]`, so previews without a database are skipped. To get previews with their own Neon branch, connect Neon's Vercel integration. Each preview then migrates its own branch, and the migration guard stops any preview that points at production.

Deploy, then add the panel's production URL to Neon Auth's trusted domains; the example uses `https://projecthub-factory.vercel.app`, so put your own domain in its place. A new branch has none, and without this sign-up fails with "Create account failed: Invalid origin.":

```sh
neon neon-auth domain add https://projecthub-factory.vercel.app --branch main
```

Then create your admin account. Sign-up is off by default. The [first admin account steps](docs/operations.md#panel-access-and-deploys) turn it on briefly, so you can register with an address from `FACTORY_ADMIN_EMAILS` and confirm it with the emailed code.

### 9. Connect the machine and start the runner

#### Connect the machine

The runner reaches the factory's data only through the panel, with a key of its own machine:

```sh
bun scripts/setup-machine.ts --panel https://<your panel domain> --no-clone --no-start
```

It first checks the programs and sign-ins of [What you need](#what-you-need), and asks before it installs one that is missing. Then it makes a key and opens the panel: check that the page shows the same code as the terminal, and press **This is mine**. The key goes to `~/.config/projecthub-factory/config.json` (mode 600) and is never shown. It works only on that machine and only for the jobs it may run. **Revoke key** on the Machines page ends that machine's access without touching the others. **New key** replaces it: paste the new one into `bun scripts/connect-machine.ts` ([Machine keys](docs/operations.md#machine-keys)).

Then take `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `NEON_REALTIME_SECRET` out of `.env.local`. The runner doesn't use them, and anyone who can read them can read and change every project. Keep them in a password manager for the few scripts that work on the database itself.

#### Start the runner

```sh
bun scripts/install-runner.ts
tail -f ~/Library/Logs/projecthub-factory/runner.log
```

With the [downloaded program](#more-machines), run `~/.config/projecthub-factory/bin/factory-runner install` instead. It registers the same service, with the same log.

This installs the LaunchAgent `com.projecthub-factory.runner`. It starts at login and restarts if it exits. Within a minute the log shows `realtime` `live` and a `heartbeat`, and you see your Mac as online under **Machines** in the panel. Once more people work in the factory, their jobs run on their own machines; an admin can share one with everyone, and a project's owner with that project ([Team](docs/operations.md#team)). The runner still needs a repo to work in, which the next section adds.

### On Windows

Run the commands from Git Bash. What differs:

- `bun scripts/install-runner.ts`, or `~/.config/projecthub-factory/bin/factory-runner install` with the [downloaded program](#more-machines), registers the Task Scheduler task `projecthub-factory-runner` instead of a LaunchAgent. It starts when you log on, runs without a window in your session, and restarts the runner 10 seconds after it exits. `--uninstall` (`~/.config/projecthub-factory/bin/factory-runner uninstall`) stops the runner and removes the task; `--dry-run` prints the task without registering it. From a checkout, the task holds the path of the `bun` that ran the installer.
- The log is `%LOCALAPPDATA%\projecthub-factory\runner.log`. Follow it with `Get-Content -Wait -Tail 20 $env:LOCALAPPDATA\projecthub-factory\runner.log` in PowerShell.
- The runner starts T3 from what `~/.t3/bin/t3.cmd` (the desktop app) or `~/.local/bin/t3.cmd` (T3's command line installer) names, never through `cmd.exe`, which would run commands hidden in an issue's title. If it says it can't read the launcher, set `T3CODE_CLI_PATH` to a T3 executable.
- Checks run in Git for Windows' bash, not in WSL.
- The machine is identified by its Windows `MachineGuid`. PCs cloned from one disk image can share it; give each its own `factory.machineId` in the config.
- `bun scripts/rollout.ts` and Modal sandboxes started from a Windows runner have not been tried.

### On Linux

For a server as much as a desktop. What differs:

- `bun scripts/install-runner.ts`, or `~/.config/projecthub-factory/bin/factory-runner install` with the [downloaded program](#more-machines), installs the systemd user service `projecthub-factory-runner` instead of a LaunchAgent. It restarts the runner 10 seconds after it exits. `--uninstall` (`~/.config/projecthub-factory/bin/factory-runner uninstall`) stops and removes it; `--dry-run` prints the unit. Run it signed in as the user the runner works as, over SSH or at the machine, not through `su` or `sudo`.
- It also turns on lingering, so the runner starts with the machine and keeps running when nobody is signed in. Where that needs an administrator, it prints the `sudo loginctl enable-linger` command to run.
- The log is `~/.local/state/projecthub-factory/runner.log`.
- On a machine without a screen, run T3 as a service too: `t3 service install`.
- The machine is identified by a hash of `/etc/machine-id`. Servers cloned from one image can share it; give each its own `factory.machineId` in the config.
- Modal sandboxes started from a Linux runner have not been tried.

### More machines

A machine can be anywhere: another room, the office, behind a VPN, a rented server. The runner connects out, to the panel and Neon (port 443), GitHub and what the agents use, and nothing connects to it, so no port has to be opened.

A further machine runs one downloaded program, `factory-runner`. It needs no clone of the factory and no Bun. One command sets it up; **Machines** → **Add machine** in the panel shows it with your address filled in. On Windows, in PowerShell:

```powershell
irm https://<your panel domain>/setup.ps1 | iex
```

On a Mac or Linux:

```sh
sh -c "$(curl -fsSL https://<your panel domain>/setup.sh)"
```

It downloads the program from the latest release, checks its SHA-256 and runs `factory-runner setup`, which:

1. Looks for git, the [GitHub CLI](https://cli.github.com), Claude Code with PStack, and T3 Code, and asks before it installs what is missing with winget, Homebrew or the maker's own installer. What needs an administrator on Linux, or isn't in Homebrew's reach on a Mac, it only names.
2. Has you sign in to GitHub and Claude, if you aren't, and asks to run T3 Code as a background service where its desktop app isn't installed.
3. Opens the panel. Check that the page shows the same code as the machine, and press **This is mine**. Without a browser there, open the address it prints anywhere, or enter the code under **Add machine**.
4. Asks whether the machine may [clone the repos it works in by itself](#let-the-runner-add-repos), into `~/factory-repos`. If not, give it each one with [`add-repo`](#add-your-repo).
5. Starts the runner as a background service: a LaunchAgent, Windows task or systemd service.

Running the command again finishes a setup that stopped halfway, and changes nothing that is done. Files Git doesn't hold, such as a repo's `.env`, are still yours to put there.

The machine doesn't need the GitHub App's key: the panel gives it a token for one repo at a time, which ends after an hour. That takes `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` [in Vercel](#8-deploy-the-panel). A machine that has `~/.config/projecthub-factory/github-app.json` goes on using it; delete the file there and it asks the panel instead. Keep it on the machine you set the factory up on, since GitHub shows the key only once. Never copy `.env.local` or `config.json` to another machine: they hold a machine's key or tokens, and maybe the database password.

With Linear, add `linearApiKey` and your `teamKey` and `label` to its `config.json`. For Claude Code in Modal, put its token in `~/.config/projecthub-factory/.env.local`.

The program is not on your `PATH`, so give its full path, `~/.config/projecthub-factory/bin/factory-runner`. It unpacks its scripts and playbooks into `~/.config/projecthub-factory/app`. Its other commands:

- `connect` takes a key you made with **New key** on the Machines page.
- `install` registers the background service; `install --dry-run` prints it without registering it.
- `restart` restarts the service; `uninstall` removes it. **Uninstall runner** on the Machines page does the same from the panel while the machine is online.
- `version` prints the version.
- `repo-secret owner/name NAME` and `sandbox-image` do what the scripts of those names do in a checkout.

A repo that commits the factory's hooks ([Add your repo](#add-your-repo)) names `bun` in `.claude/settings.json` and `.mcp.json`. A machine that works in such a repo still needs Bun on its `PATH`.

#### Update it

```sh
~/.config/projecthub-factory/bin/factory-runner update
```

This downloads the latest release, checks its SHA-256, swaps the program and restarts the service if it is installed. It does not use git. Run it on every machine after the factory changes. A push to `main` that changes the runner publishes the release ([Runner releases](docs/operations.md#runner-releases)).

#### From a checkout

A runner started from a clone with `bun scripts/install-runner.ts` keeps working. Use a checkout to set up Neon, Vercel and the GitHub App, to run `bun scripts/rollout.ts`, or to develop the factory.

To move a machine from a checkout to the downloaded program:

1. Move the tokens in the checkout's `.env.local`, such as `CLAUDE_CODE_OAUTH_TOKEN`, to `~/.config/projecthub-factory/.env.local`. Leave database and Slack variables behind.
2. Run the command above. It keeps the machine's key and replaces the service of the same name.
3. Remove the clone, unless you use it for rollout.

A machine from before there were keys also needs [connecting](#connect-the-machine) first; its runner stops at once without a key.

#### With Tailscale

Neither a VPN nor SSH is required: the machines never talk to each other, and SSH only lets you type on a machine you aren't sitting at. [Tailscale](https://tailscale.com) does that without opening a port, and the runner doesn't need it once it is installed.

For a shell on a Linux server, run `sudo tailscale set --ssh` there, then `ssh <user>@<machine>` from yours. Tailscale's default access policy allows this for your own machines; a policy you changed needs an SSH rule. A Windows PC can't be the server.

## Add your repo

A target repo is any git repo whose `origin` is on GitHub. The GitHub App must be installed on it. Jobs work on `main` unless you name another **Base branch** for the repo under [Repositories](#repositories); commit what `install-target` writes to that branch, since a job only sees what is on it.

There are two ways to add it. With the [downloaded program](#more-machines), nothing is committed to the repo:

```sh
~/.config/projecthub-factory/bin/factory-runner add-repo ~/code/my-app
~/.config/projecthub-factory/bin/factory-runner restart
```

`add-repo` takes an existing clone. It puts the reporter hooks in your own Claude Code setup on that machine, adds the clone to T3's projects and to `factory.repos`, and takes effect at the runner's next start. For a machine that is not installed yet, `install` is that start.

From a checkout, you can instead commit the hooks to the repo:

```sh
bun scripts/install-target.ts ~/code/my-app
```

This writes three things into the repo. They hold no path of your machine, so they work for every teammate who has run an install script:

- `.claude/settings.json`: the reporter hooks.
- `.mcp.json`: the `factory-report` MCP server.
- `.agents/playbooks/factory.md`: a copy of the factory playbook. Threads follow the factory's own `playbooks/factory.md`, which every launch message names; the copy may only add notes about the repo.

The hooks and the server run two small files in `~/.config/projecthub-factory/bin`, which `install-target` and `install-runner` write on each machine and which load that machine's live checkout. A repo wired by an earlier version names one machine's checkout; run `install-target` on it again and commit the result.

It merges with any settings the repo already has, adds `.claude/**` to the ESLint ignores when it can, adds the repo to `factory.repos` in your config, and adds it to T3's projects, without which T3 starts no thread in it. Running it again changes nothing.

Commit those files and push them to `main`. Every thread starts from a fresh worktree of `origin/main`, so a thread can only see the hooks once they're on `main`.

Then restart the runner so it loads the new repo: `bun scripts/install-runner.ts --uninstall && bun scripts/install-runner.ts`. At startup the runner adds each checkout in `factory.repos` to the panel's **Repositories** page, and the first one becomes the default repo when there is none yet.

### Let the runner add repos

A machine can take on the repos you add in the panel by itself, with nothing committed to them. Add `cloneReposInto` to `factory` in its `~/.config/projecthub-factory/config.json`:

```json
{ "factory": { "cloneReposInto": "~/factory-repos" } }
```

The runner then clones every enabled repo this machine may work in to `<folder>/<owner>/<name>`, adds it to T3's projects and takes its local jobs, usually within two minutes of **Add repository** plus the time the clone takes.

To choose the folder of a repo yourself, name it in `repoFolders`:

```json
{ "factory": { "repoFolders": { "me/my-app": "D:/code/my-app", "me/site": "~/work/site" } } }
```

A clone that is already there is used as it is, with your branch and uncommitted files left alone. When the folder is missing or empty, the runner clones into it. `repoFolders` wins over `cloneReposInto`, and works without it: then the machine takes on only the repos you name. The runner reads both settings again on every pass, so a change needs no restart. With `cloneReposInto` on, name the folder before you add the repo in the panel, since a repo the machine already has is not moved. Your own Claude Code sessions in such a clone show up in the panel too.

On Windows, write paths with `/`, or with `\\` for each backslash.

- **It changes your own Claude Code setup on that machine.** The reporter hooks go into `~/.claude/settings.json` and the `factory-report` server into `~/.claude.json`, beside what is there. They start in every Claude Code session on the machine, but report only sessions in the factory's checkouts and their worktrees; any other session's hook ends without sending anything.
- **It is off by default**, since the machine then runs the code of any repo added to its projects.
- The machine's own Git login must reach the repo too: threads fetch and push with it.
- Files Git doesn't hold, such as the repo's `.env`, are still yours to put there.
- To undo it, remove both settings and restart the runner. Then run `claude mcp remove --scope user factory-report` and delete the hooks that name `projecthub-factory/bin/` from `~/.claude/settings.json`. Repos it cloned report nothing after that, so take them out of `factory.repos` too or wire them with `install-target`. A repo you added with `~/.config/projecthub-factory/bin/factory-runner add-repo` relies on the same hooks and server.

## Repositories

The factory can work in several repos. **Repositories** in the panel lists each one with what needs a look, its project, how far the factory may merge there, its open jobs and its last job. Open one to see where its jobs can run (a machine's local checkout, a cloud sandbox, or neither yet). **For you** is how your own jobs use it. **Setup** has its recipe, secrets and image. **Rules**, for its project's owners and admins, has its display name, base branch, default harness and place, whether it takes new jobs, merging and **Require Bugbot review**; an admin also makes it the factory's default there.

Tasks are numbered per repo: `PF-1`, `PF-2` for `projecthub-factory`, `FD-1` for `factory-demo`. The factory makes the prefix from the repo's name; change it under **Task prefix** in the repo's **Rules**. A task keeps the key it was filed with, also when it moves to another repo, and tasks from before this keep `TASK-<n>`.

**New job** has a Repository select. A Linear issue picks its repo with a child of the **Repository** label group in Linear, named by the repo's display name (`factory-demo` for `ski043/factory-demo` unless you rename it). An issue without one goes to the default repo. A label that names an unknown or disabled repo also goes to the default, and the task or issue gets one comment saying so.

Per repo, a default harness and place apply when the ticket has no Harness or Runs on label: the ticket's label beats the repo default, which beats Settings. A local run needs the runner's checkout of the repo; without one the job runs in a Modal sandbox when Modal is ready, and otherwise stays queued.

A repo's **Base branch** is where its jobs start and what their pull requests merge into, such as `develop`; empty means `main`. The branch must exist on GitHub. A job keeps the base it started with, and the factory refuses to merge a pull request that targets another branch until you change its base on GitHub.

To add a repo, click **Add repository** on the Repositories page and pick one of the repos the GitHub App can reach. **Grant access to more repositories** opens the App's installation settings when the one you want is missing. The factory then onboards it without you:

1. If the repo's base branch has a `.factory/setup.json`, the factory uses it. Otherwise an agent reads the repo in a Modal sandbox, writes that setup recipe, runs the setup and every check until they pass, and opens a pull request titled **Add the factory setup recipe**. Merge it when it looks right.
2. If the recipe names secrets the checks need, the repo shows **Needs input** with each name and what it is for. Paste the values under the repo's **Setup**, or, when the panel has no Modal token, run the command it shows on a runner's machine (`~/.config/projecthub-factory/bin/factory-runner repo-secret owner/name NAME`, or `bun scripts/repo-secret.ts owner/name NAME` from a checkout), which asks for the value without echoing it. Values go straight to a Modal secret for that repo; neither the repo nor the factory stores them. Use test values only, never production ones: the agents working in the repo can read them. **Remove**, or the command with `--remove`, takes one out again.
3. The factory builds a warm sandbox image with the repo cloned and set up, and the repo turns **Ready**. Its Modal jobs start from that image, and a push to the base branch that changes the recipe or a lockfile rebuilds it in the background.

The new repo also gets its child in the **Repository** label group. A repo you also want to run locally still needs `~/.config/projecthub-factory/bin/factory-runner add-repo` or `bun scripts/install-target.ts` on the runner Mac ([Add your repo](#add-your-repo)), unless that machine [adds repos itself](#let-the-runner-add-repos). [docs/operations.md](docs/operations.md#onboarding-a-repository) has the details.

The Jobs page and the Inbox have a repository filter in the bar over the list. It is kept in `?repo=owner/name` and remembered for the next visit. On the Jobs page, cards and rows show their repo once more than one repo has jobs; the Inbox always shows it.

## Use it

**Start a job.** Either:

- In the panel, click **New job**, then write a title, a description, and optionally paste or drop images. **Start now** hands the task to the runners; **Add to backlog** keeps it in the Board's first column until someone presses **Start**.
- On GitHub, add the `factory` label to an issue in a repo listed under **Repositories**. It appears in the Board's Backlog, for everyone on the team; press **Start** when you want it done. A label such as `bug`, `enhancement` or `documentation` sets its kind of work. Taking the label off or closing the issue takes it out of the backlog again; a task already started is stopped on its own page. The task keeps the issue's text from when it was labelled. When the issue is edited later, its card says **Issue changed** and the task shows the new text; press **Accept** there to replace the task's title and description with it. A task with a run going has to be stopped first. Reopening or labelling the issue after its task is done files a new task in the Backlog; the done one keeps its history and pull request. If GitHub's delivery of a reopen is lost, the factory doesn't pick it up by itself: take the label off and add it again. The factory closes the issue when the pull request merges, whichever branch it merges into. Images in the issue stay links and are not downloaded.
- With Linear connected, add the `factory` label to an issue in Todo.
- In Slack, type `/factory <what to build>`, or pick **Send to factory** from a message's ⋯ menu. Both open the same form ([Connecting Slack](#connecting-slack)).

Before a task can start it needs a **Kind of work** (bug, feature, refactor, chore or docs) and a description, and a bug or a feature also needs **Done when**, in its own field or under a heading such as `## Acceptance criteria` in the description. One that lacks something stays in the backlog, marked **Needs details**, and lists what is missing when you open it. The agent follows the kind's playbook in `playbooks/kinds`.

A task in the panel can also have an **agent team**: a writer, a reviewer and a tester, each on the model you pick. The factory merges its pull request only when the reviewer and the tester both passed the latest commit ([Agent teams](docs/operations.md#agent-teams)).

A task can name an **Assignee**, the person responsible for it, whose own machine runs it if they have one, and a **Machine**. Whoever filed the task sets the assignee and can take it back; for a task from a GitHub issue that is any member. Pick the machine in the form, or from the arrow beside **Start** on the Jobs page, once the task has an assignee: one shared with the team or, when the task is yours, one of your own. For someone else's task you see only the shared ones; they pick their own. A task with a machine waits for that machine, also while it is off; any other goes to the first runner with room that may take it. Click a task to open it beside the jobs: the text, the comments, Start, Edit and Move to backlog, with Mark as done and Cancel task in its ⋯ menu. Once a runner picks it up, its run takes that place. **Mark as done** is for work you did without the factory: the task leaves the Board, and **Move to backlog** on its own page, `/tasks/<key>`, brings it back. A GitHub issue it came from stays open.

To run one task on another harness or place than Settings, pick it in the form. For a Linear issue, add a child of the **Harness** or **Runs on** label group, and to send it to another repo than the default, a child of **Repository**; `bun scripts/sync-linear-labels.ts` creates the groups ([Per-ticket overrides](docs/operations.md#per-ticket-overrides), [Repositories](#repositories)).

Within seconds the task or issue moves to In Progress, a comment says the factory took it, and a card appears in Queued. Write it the way you would for a colleague who can't ask questions: what's wrong or what you want, and how you'll know it's done. Its images are downloaded and given to a thread that runs on the machine itself; a Modal sandbox doesn't get them. For a GitHub issue, in a public or private repo, those are the images GitHub keeps: pasted ones and files of a repo. An image on another site, or one that can't be downloaded, stays a link.

**Watch it.** Cards move through Queued, Triage, Investigating, Implementing, Verifying and PR, each with one status badge and its time in the stage. Open a card to see the stage history, the agents and subagents, the models, and the spend; the expand button next to its close button (or `?full=1` in the link) opens it in full view, and Esc goes back. **Other activity** lists Claude Code sessions that report no factory stage, such as work you start by hand in a target repo. **Machines** shows each runner's Mac, its load, and its T3 projects.

![The panel's board: runs grouped by stage, each card showing its ticket, model, spend, and machine](docs/images/panel-board.png)

**What needs you.** The panel's **Inbox** collects everything waiting on you: questions, PRs handed over for review, failures, failed reverts and stops that couldn't be confirmed, each with its actions. With your Slack account connected, those of your own jobs also arrive as messages with the same buttons, which are edited once the item is resolved.

**Answer questions.** When the issue is ambiguous or something blocks the run, the card moves to Waiting, and the question is posted as a comment on the task or issue, usually with options to pick from. Reply in the Inbox, with **Answer** in Slack, or on the Linear issue. The thread continues with your answer.

**Review and merge.** At the PR stage, the issue moves to In Review with a link to the pull request, and the agent reports whether it is confident in what it built. In a repo set to **Merge when confident**, a confident PR that clears the hard limits is merged by the factory. Otherwise it lands in the Inbox: review it as you would any PR, then merge from the panel (**Merge**, or **Approve and merge** in the Inbox), with **Approve and merge** in Slack, or on GitHub, or send it back with **Request changes**. Every merge the factory makes, including your approvals, is done by the runner. A PR that edits `.github/workflows` can only be merged on GitHub, and the panel shows **Merge on GitHub** for it. A PR that adds what looks like a secret isn't merged from the panel or Slack either: replace the secret where it was issued, then take it out ([Secrets in commits](docs/operations.md#secrets-in-commits)). Either way, the issue moves to Done and the worktree or sandbox is cleaned up. If main moves on and the PR conflicts, the factory tells the thread to merge main and fix it.

**Stop a job.** Press **Stop** on the task's own page; **Open in Board** in the run's ⋯ menu goes there. For a Linear issue, remove the `factory` label or cancel the issue. The runner stops the thread.

**When it fails.** A job fails when the agent gives up, or when it stays stuck after one nudge. The reason is posted on the task or issue. A task becomes Failed; an issue goes back to Todo with the label `factory-failed` instead of `factory`. Nothing retries on its own: press **Retry** on the job's item in the panel's Inbox or in its Slack message, with an optional note for the next attempt, or add `factory` to the issue again. The retry runs on a new branch (`factory/TASK-7-a2`). A failed job's worktree is kept for three days, so you can look at what it did. Spend is measured per attempt and shown on the card; no amount stops a run.

## Settings

The panel's **Settings** page holds what you change day to day: under **Your jobs**, the model your own tasks start on, where they run and your Slack account; for admins, the same for everyone under **New jobs**, what is still missing for Modal under **Cloud sandboxes**, and **Slack notifications**. Per repo, **Repositories** sets merging (**Off**, **Trial** or **Merge when confident**) and **Require Bugbot review**. A ticket's **Harness**, **Runs on** and **Repository** labels beat the repo's defaults, which beat Settings.

The optional `factory` object in `~/.config/projecthub-factory/config.json` overrides these defaults (from `lib/config.ts`):

- `teamKey` (`FAC`) and `label` (`factory`): the Linear team and label to work on.
- `maxInFlight` (4): how many jobs this Mac runs at once, until **Jobs at once** is set for it under **Machines**, which then wins.
- `provider` (`claudeAgent`) and `model` (`claude-opus-5-6`): what new threads run on.
- `stuckAfterMinutes` (30) and `failAfterNudgeMinutes` (30): when a quiet job gets nudged, and when it fails after the nudge.
- `cleanupGraceDays` (3): how long a failed job's worktree is kept.

[docs/operations.md](docs/operations.md) lists the rest.

If you change the team key or label, also change them in the ingest Function (`FACTORY_TEAM_KEY` and `FACTORY_LABEL`, with the `neon functions deploy` command from step 6) and in Vercel. Then rerun `bun scripts/install-webhooks.ts` for a new team.

## Running jobs in Modal sandboxes

Instead of this Mac's T3, the runner can start each job in its own Modal sandbox, so jobs don't share a machine and more of them run at once. On the runner Mac:

```sh
uv tool install modal && modal token new
bun scripts/sandbox-image.ts
mkdir -p ~/.codex-factory-1 && CODEX_HOME=~/.codex-factory-1 codex login --device-auth
```

With the downloaded program, build the image with `~/.config/projecthub-factory/bin/factory-runner sandbox-image` instead.

For Claude Code jobs, run `claude setup-token`, add the token as `CLAUDE_CODE_OAUTH_TOKEN=...` to `~/.config/projecthub-factory/.env.local` (a runner started from a checkout also reads the checkout's `.env.local`) and restart the runner. Without it, those jobs run on Codex. A Claude Code job needs no Codex login, so with the token any number of them run side by side, up to `factory.sandbox.maxParallel` (4) and `factory.maxInFlight` (4). Each Codex job holds one Codex login while its sandbox runs: each extra login (`~/.codex-factory-2` and so on) lets one more Codex sandbox run; list them in `factory.sandbox.codexSlots`.

The panel's **Settings** → **Cloud sandboxes** shows anything still missing. Once it is ready, set **Run on** to **Cloud sandbox** under **New jobs**. A job waiting for review or an answer hibernates to a snapshot after five minutes and wakes when it is needed, so it does not pay for a running sandbox while it waits. Claude Code and Codex jobs show stages and cost; other harnesses show neither. The runner rebuilds the image itself when a pin or a playbook changes; rebuild it by hand (`~/.config/projecthub-factory/bin/factory-runner sandbox-image`, or `bun scripts/sandbox-image.ts` from a checkout) when the hooks or the MCP server change. [docs/operations.md](docs/operations.md#running-jobs-in-modal-sandboxes) has the details, including opening a sandboxed job in T3.

## Connecting Slack

Optional. The factory messages each person in Slack when a job of theirs needs them or the factory merges or reverts it on its own, and edits the message once it's resolved. A job nobody has goes to its project's owners. The messages carry the Inbox's buttons (**Approve and merge**, **Request changes**, **Answer**, **Close**, **Dismiss**), and `/factory` or the **Send to factory** message shortcut files new jobs. Everyone can do from Slack only what they can do in the panel.

An admin sets it up once:

1. Create the app at [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From a manifest**, with the manifest in [docs/operations.md](docs/operations.md#slack-notifications), then install it to your workspace. Change the panel URL in it if yours isn't `projecthub-factory.vercel.app`.
2. Add `SLACK_BOT_TOKEN` (**OAuth & Permissions** → Bot User OAuth Token) and `SLACK_SIGNING_SECRET` (**Basic Information** → App Credentials) to the panel's Vercel environment for Production, then redeploy. The runners need neither.
3. In the panel's **Settings** → **Slack notifications**, pick a direct message to each person or one channel, the events you want and optional quiet hours, then save.

Then each person, the admin included, opens **Settings** → **Your jobs**, presses **Connect Slack** and sends the command it shows in any Slack conversation. **Send test message** there shows that it works.

[docs/operations.md](docs/operations.md#slack-notifications) has the details.

## Updating

After a merge to `main`, update the live checkout with:

```sh
bun scripts/rollout.ts
```

It waits for Vercel's production deploy (which runs the migrations), stops the runner, pulls, asks for this machine's key if it has none, redeploys the ingest Function and rebuilds the sandbox image when they changed, and starts the runner again. [docs/operations.md](docs/operations.md#rolling-out-a-merge) has the steps and the opt-in canary.

On a machine with the downloaded program, run `~/.config/projecthub-factory/bin/factory-runner update` instead ([Update it](#update-it)).

## Troubleshooting

- **Start with the runner log**: `~/Library/Logs/projecthub-factory/runner.log`. Each line is one JSON event. Errors name the step that failed.
- **A task keeps waiting for a runner.** Check **Machines**: the machine it names, else its person's own, else a shared one, must be online with fewer jobs than its **Jobs at once**.
- **A Linear issue isn't picked up.** Check that the runner's config has `linearApiKey`. Check that it is in your team (`teamKey`), has the label, and is in an unstarted state such as Todo. Also check that **Repositories** lists at least one repo or `factory.repos` isn't empty, and that the Linear webhook exists under Linear → Settings → API. The runner also polls every 90 seconds, so a missed webhook only delays the job.
- **Machine shows offline.** The runner isn't sending heartbeats. Check `launchctl list | grep projecthub-factory`, then the log. Run `bun runner/index.ts --once` in the live checkout to do one pass by hand and see its output. "This machine's key is not valid" means it was revoked or replaced: [connect the machine](#connect-the-machine) again and restart its runner.
- **Sign-up fails with "Invalid origin."** Neon Auth only accepts sign-ups from its trusted domains, and the panel's domain isn't one of them. Run `neon neon-auth domain add https://<your panel domain> --branch main`, then sign up again. See [the first admin account steps](docs/operations.md#panel-access-and-deploys).
- **The board has no live updates.** Check the three Realtime variables in Vercel. Previews never subscribe to live updates; only production does.
- **A run has no stages or costs.** The target repo's hooks aren't reaching ingest. Check that the files from `install-target` are on the repo's `main`, or that `add-repo` added the clone on that machine, and that the machine is [connected](#connect-the-machine), which writes the `secret` its hooks report with.
- **You moved the live checkout.** The files in `~/.config/projecthub-factory/bin` and the LaunchAgent, Windows task or systemd service hold its old path. Run `install-runner` again; it rewrites both.
- **Repositories shows a repo as failed with "The image build was still running after 45 minutes, so the factory stopped it."** The runner never saw the warm-image build finish, for example because a rollout restarted it while the build ran. Until a new image lands, that repo's jobs run without a warm image (the runner logs `sandbox:warm-image-outdated`), so they clone and install from scratch. Press **Rebuild image** on the repo's Repositories entry; the image builds in a few minutes and the repo returns to Ready. See Freshness in [Onboarding a repository](docs/operations.md#onboarding-a-repository).

## Developing

Work in a separate clone or worktree, never in the live checkout. Run `bun dev` for the panel against a Neon branch of your own, not `main`.

`bun run test:regressions` runs every `scripts/*-regressions.ts` against a throwaway Neon branch made from production. It deletes the branch when the run ends. Pass a prefix to run a subset, for example `bun run test:regressions ingest`. During a test run, the real Linear client, the GitHub App and `t3` commands refuse to run, so a test can't touch real work.

## Further reading

- [docs/operations.md](docs/operations.md): how each part behaves, including the runner, write-back, retries, spend, cleanup, the watchdog, sign-in and deploys.
- [playbooks/factory.md](playbooks/factory.md): what each factory thread is told to do.
- [docs/research/](docs/research/): background reports from the initial investigation.
