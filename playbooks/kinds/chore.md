Dependencies, CI, tooling or cleanup. No bundled playbook fits; use the stages of the factory playbook with these steps.

- It is done when the change is made and the product behaves as before.
- Dependencies: read the changelog between the two versions, change only what is asked, let the package manager write the lockfile, and name any breaking change you handled.
- CI and scripts: never weaken a check to make it pass. The factory can't merge a pull request that edits `.github/workflows`; the owner merges it on GitHub, so touch workflows only when the task asks for it and say so in the assessment's `notes`.
- Cleanup: search for uses, dynamic ones too, before you delete anything.
- The failing-test rule for bugs does not apply. Run every check before you push. Title the pull request `chore(...)`, `build(...)` or `ci(...)`.
