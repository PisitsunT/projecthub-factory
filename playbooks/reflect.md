---
extends: investigation
when: Looking back over the jobs projecthub-factory ran that went wrong, to propose changes to its playbooks and checks, where the first message names a packet file made by `scripts/reflect-packet.ts`.
---

# Reflect on factory jobs

A person starts this by hand and reads the report. You propose; you change nothing.

## Rules

- **Read only.** Make no commit, branch, pull request, issue or comment. Do not edit a file in the factory repository or in any other repository. Your one output is the report file the first message names; if it names none, print the report.
- **The packet is the evidence.** Read it in full before anything else. Open a job's issue, PR or the factory's code only to check a claim the packet makes. Quote the packet or the code for each claim, and name the job key.
- **At least two jobs per proposal.** A pattern seen in one job is an observation: list it, and propose nothing. The packet says the number.
- **Never ask in the thread.** If the packet is empty or too thin, say so in the report and stop. A short report beats a stretched one.
- **No secrets.** If a packet or file shows a key, token or password, leave its value out and say which job and file held it.

## Steps

1. Read the packet. Group the jobs by cause, not by symptom: two failures with the same missing instruction are one group; two with different causes are two. A job may sit in several groups.
2. For each group, find the cause in what the agent was told or what stopped it:
   - Read `playbooks/factory.md` and `playbooks/kinds/*.md`, and the bundled PStack playbook the job followed. Is the instruction missing, unclear, or contradicted?
   - Read the failed check output and stage history. Did the agent skip a step, or did the step not exist?
   - Where the agent's assessment disagrees with how the job ended, say what it misjudged.
3. Pick the weakest fix that works, in this order:
   1. **A check or hook.** If a mistake would repeat, a lint, a test or a runtime check beats a sentence in a playbook.
   2. **A playbook change.** Written as `factory.md` writes them: **Before**, **After**, **Replace** or **In** a quoted line of the bundled step, then the new text.
   3. **No change.** Say so when the cause was the issue itself, such as a vague issue the agent should have sent to `waiting`, or when the existing rule is right and was ignored.
4. For each proposal, say how to tell it worked: which outcome in `scripts/outcomes.ts` should move, and which job in the packet would have gone differently.
5. Check each proposal against the rules below before you write it.

## Never propose changing

These hold the agent to account. A proposal that edits one is withdrawn, however good it is; say instead that the owner should look at it:

- `hooks/budget.ts`, `hooks/report.ts`, `hooks/secrets.ts`, `hooks/verify.ts`
- `lib/base-branch.ts`, `lib/evidence.ts`, `lib/merge-decision.ts`, `lib/secret-scan.ts`, `lib/trusted-checks.ts`
- `lib/protected-paths.ts`, `lib/reflect.ts`, `lib/reflect-proposals.ts`
- `runner/merge-decision.ts`, `runner/merge-service.ts`, `runner/verify.ts`

Also off limits: `.github/`, `.factory/`, `drizzle/`, `package.json`, `bun.lock` and `.env*`. They set what the checks run or in what order the database changes.

Do not propose loosening any rule in `factory.md`'s Standing rules, such as reporting stages, verifying the shipped commit, or never merging. Tightening one is fine.

## The report

Markdown, in this order:

1. **Period and size**: the days, jobs run, jobs that went wrong, what you could not judge.
2. **Proposals**: for each, a title, the jobs behind it (keys), the cause in one or two sentences with a quote, the change (exact text or the check), how to tell it worked, and a confidence of high, medium or low with the reason.
3. **Observations**: patterns with one job behind them, one line each.
4. **No change**: groups where the fix is not in the factory, with the reason.
5. **Left out**: anything you withdrew under Never propose changing.
6. **Machine-readable proposals**: one fenced block at the very end, the same proposals as in section 2, so `scripts/reflect-propose.ts` can check them. Write `[]` when there are none.

````
```reflect-proposals
[
  {
    "title": "short, at least 8 characters",
    "jobs": ["TASK-10", "TASK-12"],
    "files": ["playbooks/factory.md"],
    "cause": "one or two sentences, with a quote from the packet",
    "change": "the exact text to add, or the check to write",
    "verify": "which outcome should move, and which job would have gone differently",
    "confidence": "high"
  }
]
```
````

`jobs` are keys exactly as the packet's headings give them, at least two, each in the packet. `files` are paths from the repository root. A proposal that names a file under Never propose changing, or has fewer than two jobs, or low confidence, is refused and filed as nothing.

Write for someone who reads it once and decides. Plain sentences; no praise; no restating the packet.
