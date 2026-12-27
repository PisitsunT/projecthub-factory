// Files that hold the factory's agents to account: the checks they must pass, the secret scan, the
// merge decision, their budget and their reports. An agent that could rewrite them could excuse
// itself, so a pull request that edits one is handed to the owner (lib/trusted-checks.ts) and a
// proposal to change one is refused (lib/reflect-proposals.ts). Plain data, so both read it.

export const PROTECTED_PATHS = [
  "hooks/budget.ts",
  "hooks/report.ts",
  "hooks/secrets.ts",
  "hooks/verify.ts",
  "lib/base-branch.ts",
  "lib/evidence.ts",
  "lib/merge-decision.ts",
  "lib/protected-paths.ts",
  "lib/reflect-proposals.ts",
  "lib/reflect.ts",
  "lib/secret-scan.ts",
  "lib/trusted-checks.ts",
  "runner/merge-decision.ts",
  "runner/merge-service.ts",
  "runner/verify.ts",
] as const;

export const normalizePath = (path: string) => path.replaceAll("\\", "/").replace(/^\.\//, "");

export const isProtectedPath = (path: string) => (PROTECTED_PATHS as readonly string[]).includes(normalizePath(path));
