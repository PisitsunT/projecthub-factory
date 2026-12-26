// Finds secrets in lines a change adds: by the shape of a token, by the value of a secret this
// machine or sandbox holds, and by a committed .env file. A finding says where and what kind, never
// the text itself, since reasons reach the PR, the issue, Slack and the audit log. Pure, so the push
// hook, factory-verify, the runner's look at a pull request and the regressions share it.
//
// lib/recipe.ts `redact` is broader on purpose: hiding too much of a log costs nothing, while a
// false finding here stops a merge. So a shape needs a known prefix, not only a long random string.

export type AddedLine = { line: number; text: string };
export type AddedFile = { path: string; lines: readonly AddedLine[] };
export type SecretFinding = { path: string; /** Null for the file as a whole. */ line: number | null; kind: string };
export type KnownSecret = { name: string; value: string };

/** A group, where a shape has one, is the secret part. */
const SHAPES: readonly { kind: string; pattern: RegExp }[] = [
  { kind: "a GitHub token", pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g },
  { kind: "an Anthropic key", pattern: /(?<![\w-])sk-ant-[a-z0-9]+-[\w-]{32,}/g },
  { kind: "an OpenAI key", pattern: /(?<![\w-])sk-(?:(?:proj|svcacct|admin)-[\w-]{32,}|[A-Za-z0-9]{40,})/g },
  { kind: "a Slack token", pattern: /(?<![\w-])(?:xox[abposre]|xapp)-\d[\w-]{20,}/g },
  { kind: "a Slack webhook URL", pattern: /https:\/\/hooks\.slack\.com\/services\/(T\w+\/B\w+\/\w{16,})/g },
  { kind: "an AWS access key", pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g },
  { kind: "a Google API key", pattern: /(?<![\w-])AIza[\w-]{35}(?![\w-])/g },
  { kind: "a Google OAuth secret", pattern: /(?<![\w-])GOCSPX-[\w-]{28}(?![\w-])/g },
  { kind: "a live Stripe key", pattern: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{20,}/g },
  { kind: "an npm token", pattern: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g },
  { kind: "a GitLab token", pattern: /(?<![\w-])glpat-[\w-]{20,}/g },
  { kind: "a SendGrid key", pattern: /(?<![\w-])SG\.[\w-]{22}\.[\w-]{43}(?![\w-])/g },
  { kind: "a Linear key", pattern: /(?<![A-Za-z0-9])lin_(?:api|oauth)_[A-Za-z0-9]{32,}/g },
  { kind: "a Neon key", pattern: /(?<![A-Za-z0-9])napi_[a-z0-9]{40,}/g },
  { kind: "a Modal token secret", pattern: /(?<![\w-])as-[A-Za-z0-9]{22}(?![\w-])/g },
  { kind: "a factory machine key", pattern: /(?<![A-Za-z0-9])(?:pfm_[\w-]{43}|pfr_[0-9a-f]{64})(?![\w-])/g },
  // The end of the line or an escaped newline after it: code that looks for the header has a quote there.
  { kind: "a private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?=\s*$|\\r|\\n)/g },
];

/** A connection string with a password in it. */
const CONNECTION = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver):\/\/[^\s:/@"'`]*:([^\s/@"'`]+)@([^\s/:?"'`,]+)/g;
const EXAMPLE_HOST = /(?:^|\.)(?:example(?:\.\w+)?|localhost|local|test|invalid|internal)$/;
const MIN_PASSWORD = 6;
const PLACEHOLDER_PASSWORD =/^(?:pass(?:word)?|pwd|secret|postgres|root|admin|user|test|x+|\*+|\.+)$/i;
/** Interpolated or named, as in ${PASSWORD}, $PASSWORD, <password>, {password} or %s. */
const VARIABLE = /[${}<>[\]]|^%/;

const PLACEHOLDER = /example|placeholder|redacted|changeme|your[-_]|xxxx|dummy|fake|0123456789|1234567890|abcdefgh/i;
const MIN_DISTINCT = 8;

/** A made-up token in a test or a document: it says so, or it repeats a few characters. */
const isPlaceholder = (token: string) => PLACEHOLDER.test(token) || new Set(token.slice(-24)).size < MIN_DISTINCT;

function shapesIn(text: string): string[] {
  const kinds = new Set<string>();
  for (const { kind, pattern } of SHAPES) {
    for (const match of text.matchAll(pattern)) {
      if (kind === "a private key" || !isPlaceholder(match[1] ?? match[0])) kinds.add(kind);
    }
  }
  for (const [, password, host] of text.matchAll(CONNECTION)) {
    // A name without a dot is a container or an alias, reachable from nowhere else.
    if (!host!.includes(".") || /^(?:127\.|0\.0\.0\.0)/.test(host!) || EXAMPLE_HOST.test(host!.toLowerCase())) continue;
    if (password!.length < MIN_PASSWORD || VARIABLE.test(password!) || VARIABLE.test(host!) || PLACEHOLDER_PASSWORD.test(password!) || PLACEHOLDER.test(password!)) continue;
    kinds.add("a database password");
  }
  return [...kinds];
}

const MIN_VALUE = 8;
/** A line of a longer value, such as a key file's, is looked for on its own from this length. */
const MIN_VALUE_LINE = 24;
const ORDINARY = /^(?:production|development|staging|localhost|disabled|required|password|postgres|undefined|\d+|[\w.-]+:\d+)$/i;
/** An address holds a secret only through a password or a query. */
const PLAIN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^\s@?]*$/i;
const LOCAL_URL = /^[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@]*@)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?]|$)/i;

/** A host name, or a cloud region such as eu-central-1. */
const PLACE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?|[a-z]{2}(?:-[a-z]+)+-?\d)$/;

/** Left to fill in. Narrower than PLACEHOLDER, since a value that is set may hold any of those words. */
const UNSET = /^(?:your[-_].*|<.*>|change[-_]?me|placeholder)$/i;

/** The texts that give a secret away; none for a value that is also an ordinary word or address: a recipe lists every variable its checks read. */
function needles(value: string): string[] {
  const text = value.trim();
  if (text.length < MIN_VALUE || ORDINARY.test(text) || PLACE.test(text) || UNSET.test(text) || PLAIN_URL.test(text) || LOCAL_URL.test(text)) return [];
  if (!/[\r\n]/.test(text)) return [text];
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length >= MIN_VALUE_LINE && !line.startsWith("-----"));
}

const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]+)?$/i;
/** What a repository may share: a template, or a test setup, whose lines are still looked at. */
const SHARED_ENV_FILE = /\.(?:example|sample|template|dist|defaults|test|ci)$/i;
export const isEnvFile = (path: string) => ENV_FILE.test(path) && !SHARED_ENV_FILE.test(path);

/** Every secret the added lines hold, one finding per place and kind. */
export function findSecrets(files: Iterable<AddedFile>, known: readonly KnownSecret[] = []): SecretFinding[] {
  const values = known.flatMap(({ name, value }) => needles(value).map((needle) => ({ name, needle })));
  const found = new Map<string, SecretFinding>();
  const add = (finding: SecretFinding) => found.set(`${finding.path}\0${finding.line}\0${finding.kind}`, finding);
  for (const { path, lines } of files) {
    if (isEnvFile(path)) add({ path, line: null, kind: "a .env file" });
    for (const { line, text } of lines) {
      for (const kind of shapesIn(text)) add({ path, line, kind });
      for (const { name, needle } of values) if (text.includes(needle)) add({ path, line, kind: `the value of ${name}` });
    }
  }
  return [...found.values()];
}

const LISTED = 5;

/** "a GitHub token in src/a.ts:3, a .env file in .env". */
export function describeFindings(findings: readonly SecretFinding[], limit = LISTED) {
  const named = findings.slice(0, limit).map(({ path, line, kind }) => `${kind} in ${path}${line === null ? "" : `:${line}`}`);
  return `${named.join(", ")}${findings.length > limit ? ` and ${findings.length - limit} more` : ""}`;
}

/** A whole file as added lines. */
export const wholeFile = (path: string, text: string): AddedFile => ({ path, lines: text.split("\n").map((line, i) => ({ line: i + 1, text: line })) });

const HUNK = /^(@@+) (?:-\S+ )+\+(\d+)(?:,\d+)? @@/;

/**
 * Reads the hunks of one file's diff, one line at a time, into the lines it adds. A merge commit's
 * combined diff has one mark per parent; only a line that no parent has is the merge's own.
 */
function hunkReader() {
  const lines: AddedLine[] = [];
  let parents = 0;
  let at = 0;
  return {
    lines,
    /** False for a line outside any hunk, such as a file header. */
    read(line: string): boolean {
      const hunk = HUNK.exec(line);
      if (hunk) {
        parents = hunk[1]!.length - 1;
        at = Number(hunk[2]);
        return true;
      }
      if (parents === 0) return false;
      const marks = line.slice(0, parents);
      // "\ No newline at end of file" is no line of either version.
      if (marks.startsWith("\\") || marks.includes("-")) return true;
      if (marks === "+".repeat(parents)) lines.push({ line: at, text: line.slice(parents) });
      at++;
      return true;
    },
  };
}

/** The lines one file's patch adds, as GitHub's API gives it: hunks only. */
export function addedInPatch(patch: string): AddedLine[] {
  const reader = hunkReader();
  for (const line of patch.split("\n")) reader.read(line);
  return reader.lines;
}

const unquoted = (path: string) => (path.startsWith('"') ? path.slice(1, -1).replace(/\\(["\\])/g, "$1") : path);
const NEW_FILE = /^\+\+\+ (.+?)\t?$/;
const BINARY = /^Binary files .+ and (.+) differ$/;

/** The files and added lines in `git log -p` output, whose paths carry git's a/ and b/ prefixes. */
export function addedInLog(log: string): AddedFile[] {
  const files: AddedFile[] = [];
  let reader = hunkReader();
  const open = (named: string) => {
    const path = unquoted(named);
    if (path.startsWith("b/")) files.push({ path: path.slice(2), lines: reader.lines });
  };
  for (const line of log.split("\n")) {
    // No line inside a hunk starts with these: each has its mark first.
    if (line.startsWith("diff --") || line.startsWith("commit ")) {
      reader = hunkReader();
      continue;
    }
    if (reader.read(line)) continue;
    const named = NEW_FILE.exec(line) ?? BINARY.exec(line);
    if (named) open(named[1]!);
  }
  return files;
}

/** What the look at a pull request's files found, as reasons; null for nothing. */
export type PullSecrets = { found: string | null; unread: string | null };
export const NO_SECRETS: PullSecrets = { found: null, unread: null };

export function pullSecrets(findings: readonly SecretFinding[], unread: readonly string[]): PullSecrets {
  return {
    found:
      findings.length > 0
        ? `The pull request adds what looks like a secret: ${describeFindings(findings)}. It is on GitHub already, so replace it where it was issued, then take it out. If it is no secret, merge on GitHub.`
        : null,
    unread: unread.length > 0 ? `The factory couldn't look for secrets in ${unread.slice(0, 3).join(", ")}${unread.length > 3 ? ` and ${unread.length - 3} more` : ""}.` : null,
  };
}
