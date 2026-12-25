/** Carries one operation to the panel for a machine and brings back what it answered. */
export type Send = (name: string, body: string, machine: string) => Promise<{ status: number; body: string }>;

/** How the runner reaches the panel; unset, over HTTP. Regressions answer it in their own process (scripts/test-guard.ts). */
export const transport: { send?: Send } = {};
