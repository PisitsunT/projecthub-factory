import { z } from "zod";
import { forbidInTest } from "../test-mode";
import { GITHUB_API, githubRequest, installationTokens, type RepoName, type TokenSource } from "./app";

// Downloads the images an issue embeds (`issueImageLink` in lib/tasks.ts says which). An attachment
// of a private repo has no API of its own, and its link needs a signed-in browser. The issue's body
// as GitHub renders it for the App has a signed link to each one instead, good for a few minutes.

const RAW = "https://raw.githubusercontent.com";
const GUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A signed link's path ends in the attachment's id, as its own link does. */
const SIGNED_LINK = new RegExp(`https://private-user-images\\.githubusercontent\\.com/\\d+/\\d+-(${GUID})(?:\\.\\w+)?\\?[^"'\\s<>]+`, "gi");

const renderedSchema = z.object({ body_html: z.string().nullish() });

type Options = { api?: string; tokens?: Pick<TokenSource, "get">; fetch?: typeof fetch };

/** A repo's file by its page or raw link; undefined for any other link. */
function repoFile(link: string) {
  // Parsed first, so a path with `..` counts as the repo it really leads to.
  const { host, pathname } = new URL(link);
  const [, repo, path] = (host === "github.com" ? /^\/([^/]+\/[^/]+)\/(?:blob|raw)\/(.+)$/ : host === "raw.githubusercontent.com" ? /^\/([^/]+\/[^/]+)\/(.+)$/ : /^$/).exec(pathname) ?? [];
  return repo && path ? { repo, url: `${RAW}/${repo}/${path}` } : undefined;
}

/** Loads the images of one issue, which it reads once, when the first attachment is asked for. */
export function issueImageLoader(repo: RepoName, number: number, { api = GITHUB_API, tokens = installationTokens, fetch: fetchImpl = fetch }: Options = {}) {
  if (api === GITHUB_API) forbidInTest("the GitHub App");
  let signed: Promise<Map<string, string>> | undefined;
  const readSigned = async () => {
    const { json } = await githubRequest(api, await tokens.get(repo), "GET", `/repos/${repo}/issues/${number}`, { accept: "application/vnd.github.full+json" });
    const html = renderedSchema.parse(json).body_html ?? "";
    return new Map([...html.matchAll(SIGNED_LINK)].map((m) => [m[1]!.toLowerCase(), m[0].replaceAll("&amp;", "&")]));
  };

  const download = async (url: string, token?: string) => {
    const res = await fetchImpl(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      // A public attachment's own link redirects to GitHub's storage; the token never follows one.
      redirect: token ? "error" : "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return { contentType: (res.headers.get("content-type") ?? "").split(";")[0]!.trim(), bytes: new Uint8Array(await res.arrayBuffer()) };
  };

  return async (link: string) => {
    const file = repoFile(link);
    if (file) return download(file.url, file.repo.toLowerCase() === repo.toLowerCase() ? await tokens.get(repo) : undefined);
    const guid = new RegExp(GUID, "i").exec(link)?.[0].toLowerCase();
    // The older upload host is public and has no signed links.
    if (!guid || new URL(link).host === "user-images.githubusercontent.com") return download(link);
    return download((await (signed ??= readSigned())).get(guid) ?? link);
  };
}
