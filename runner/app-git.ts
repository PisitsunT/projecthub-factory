// How the runner's own git commands act as the GitHub App, for a revert or the clone of a new repo.

const TOKEN_ENV = "FACTORY_GIT_TOKEN";

/** git asks this helper for the password, so the token lives in the environment and never in argv or a URL. */
export const CREDENTIALS = ["-c", "credential.helper=", "-c", `credential.helper=!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$${TOKEN_ENV}"; }; f`];

export const IDENTITY = ["-c", "user.name=projecthub-factory", "-c", "user.email=projecthub-factory@users.noreply.github.com"];

/** The environment CREDENTIALS reads the token from. */
export const tokenEnv = (token: string): Record<string, string> => ({ [TOKEN_ENV]: token, GIT_TERMINAL_PROMPT: "0" });
