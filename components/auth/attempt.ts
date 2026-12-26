type AuthError = { message?: string; code?: string; status?: number };
export type AuthFailure = { message: string; unverified: boolean; wrong: boolean };

// Better Auth returns EMAIL_NOT_VERIFIED; the Neon client rethrows it as email_not_confirmed.
const UNVERIFIED = new Set(["EMAIL_NOT_VERIFIED", "email_not_confirmed"]);
const WRONG = new Set(["INVALID_EMAIL_OR_PASSWORD", "INVALID_PASSWORD", "invalid_credentials"]);

function failure(error: AuthError, fallback: string): AuthFailure {
  const code = error.code ?? "";
  // The Neon client also calls a missing session invalid_credentials, but keeps the server's words.
  if (/^unauthorized$/i.test(error.message ?? "")) return { message: "Your session ended. Sign in again.", unverified: false, wrong: false };
  return { message: error.message || fallback, unverified: UNVERIFIED.has(code), wrong: WRONG.has(code) };
}

export async function attempt(call: () => Promise<{ error: AuthError | null }>, fallback: string) {
  // The Neon client throws on an HTTP error even though Better Auth documents a returned error.
  try {
    const { error } = await call();
    return error ? failure(error, fallback) : null;
  } catch (error) {
    return failure(error instanceof Error ? (error as AuthError) : {}, fallback);
  }
}
