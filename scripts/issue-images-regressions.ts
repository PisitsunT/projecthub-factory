import "./test-guard";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { RepoName } from "../lib/github/app";

// The images of a GitHub issue reach the agent as files, as a New job's do: from public and private
// repos, only from where GitHub keeps them, and a failed one leaves its link.

const { ATTACHMENTS_DIR, boardRuntime } = await import("../lib/sources");
const { issueImageLoader } = await import("../lib/github/issue-images");
await import("../runner/sources");
const { withLocalImages } = await import("../runner/ops");

const REPO = "o/my_app";
const ISSUE = `https://github.com/${REPO}/issues/7`;
const TOKEN = "ghs_fake";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const guid = (n: number) => `8b1f246c-9649-4400-9476-${String(n).padStart(12, "0")}`;
const asset = (n: number) => `https://github.com/user-attachments/assets/${guid(n)}`;
const signed = (n: number) => `https://private-user-images.githubusercontent.com/54/67-${guid(n)}.png?jwt=a.${n}&x=1`;
const raw = (path: string) => `https://raw.githubusercontent.com/${path}`;

type Answer = { status?: number; type?: string };
/** GitHub, with an issue whose rendered body has `html` (null: it can't be read) and these files; anything else is a 404. */
function fakeGitHub(html: string | null, files: Record<string, Answer>) {
  const calls: { url: string; auth: string | null; redirect: string | undefined }[] = [];
  const reads: string[] = [];
  const fetchFake = (async (input: string, init: RequestInit) => {
    calls.push({ url: input, auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    const answer = files[input] ?? { status: 404 };
    return new Response(PNG, { status: answer.status ?? 200, headers: { "content-type": answer.type ?? "image/png" } });
  }) as unknown as typeof fetch;
  const server = createServer((request, response) => {
    reads.push(`${request.url} ${request.headers.accept} ${request.headers.authorization}`);
    response.writeHead(html === null ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(html === null ? { message: "Not Found" } : { body_html: html }));
  });
  server.listen(0, "127.0.0.1");
  boardRuntime.issueImages = async (repo, number) => {
    if (!server.listening) await once(server, "listening");
    return issueImageLoader(repo as RepoName, number, { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokens: { get: async () => TOKEN }, fetch: fetchFake });
  };
  return { calls, reads, stop: () => server.close() };
}

const stamp = `${process.pid}${Date.now()}`;
const used: string[] = [];
let keys = 0;
const job = (issue_url: string | null = ISSUE) => {
  const key = `IMG-${stamp}${++keys}`;
  used.push(key);
  return { source: "board" as const, key, source_state: { announced: true, overrides: { harness: [], runsOn: [], repository: [] }, issue_url } };
};
const filesIn = (text: string) => text.split("\n").filter((line) => line.startsWith(`- ${ATTACHMENTS_DIR}`)).map((line) => line.slice(2));
const img = (src: string) => `<a href="${src.replaceAll("&", "&amp;")}"><img width="3" src="${src.replaceAll("&", "&amp;")}" alt="Image"></a>`;

const original = boardRuntime.issueImages;
try {
  {
    // A private repo: the attachment's own link is a 404 to the App, and only the signed one opens.
    const github = fakeGitHub(img(signed(1)) + img(signed(2)), { [signed(1)]: {}, [signed(2)]: { type: "image/jpeg" } });
    const it = job();
    const text = `Broken:\n<img width="1248" height="391" alt="Image" src="${asset(1)}" />\nand ![after](${asset(2)}) again ![x](${asset(1)})`;
    const out = await withLocalImages(it, text);
    github.stop();
    const files = filesIn(out);
    assert.equal(files.length, 2, "both forms GitHub writes are saved, each once");
    assert.deepEqual(new Uint8Array(readFileSync(files[0]!)), PNG, "byte for byte");
    assert.equal(out.split("## Images")[0], `Broken:\n[image: ${files[0]}]\nand [image: ${files[1]}] again [image: ${files[0]}]\n\n`, "and the text points at the files");
    assert.match(out, /Open each one with the Read tool before you start/, "as for a New job");
    assert.deepEqual(github.calls.map((c) => [c.url, c.auth]), [[signed(1), null], [signed(2), null]], "a signed link is opened without the token");
    assert.deepEqual(github.reads, [`/repos/${REPO}/issues/7 application/vnd.github.full+json Bearer ${TOKEN}`], "the issue is read once, as the App");

    const again = fakeGitHub(null, {});
    assert.equal(await withLocalImages(it, text), out, "a relaunch gives the same text");
    again.stop();
    assert.equal(again.calls.length + again.reads.length, 0, "from the files on disk");
  }

  {
    // An attachment no longer in the issue has no signed link; a public one opens by its own.
    const github = fakeGitHub("<p>edited</p>", { [asset(3)]: {} });
    const out = await withLocalImages(job(), `![a](${asset(3)}) ![b](${asset(4)})`);
    github.stop();
    assert.equal(filesIn(out).length, 1);
    assert.ok(out.includes(`![b](${asset(4)}) (the factory could not download this image: GitHub answered 404)`), "a failed one keeps its link with the reason");
    assert.ok(github.calls.every((c) => c.auth === null), "and neither is sent the token");
  }

  {
    // Files of a repo: the App's token goes only to the issue's own.
    const old = `https://user-images.githubusercontent.com/1/2-${guid(5)}.png`;
    const github = fakeGitHub("", { [raw(`${REPO}/main/docs/a.png`)]: {}, [raw(`${REPO}/main/b.png`)]: {}, [raw("other/repo/main/c.png")]: {}, [old]: {} });
    const out = await withLocalImages(job(), `![a](https://github.com/${REPO}/blob/main/docs/a.png?raw=true) ![b](${raw(`${REPO}/main/b.png`)}) ![c](https://github.com/other/repo/raw/main/c.png) ![d](${old} "title")`);
    github.stop();
    assert.equal(filesIn(out).length, 4);
    assert.deepEqual(
      github.calls.map((c) => [c.url, c.auth, c.redirect]),
      [
        [raw(`${REPO}/main/docs/a.png`), `Bearer ${TOKEN}`, "error"],
        [raw(`${REPO}/main/b.png`), `Bearer ${TOKEN}`, "error"],
        [raw("other/repo/main/c.png"), null, "follow"],
        [old, null, "follow"],
      ],
    );
  }

  {
    const elsewhere = [
      "![a](https://example.com/a.png)",
      `<img src="https://example.com/?u=${asset(1)}">`,
      `![b](https://github.com.example.com/user-attachments/assets/${guid(1)})`,
      `![c](https://github.com@example.com/user-attachments/assets/${guid(1)})`,
      "![d](https://camo.githubusercontent.com/ab/68747470)",
      "![e](http://169.254.169.254/latest)",
      `![f](https://github.com/${REPO}/issues/7)`,
      `A link, not an image: ${asset(1)}`,
    ].join("\n");
    const github = fakeGitHub(img(signed(1)), { [signed(1)]: {} });
    assert.equal(await withLocalImages(job(), elsewhere), elsewhere, "an image on another site, or that GitHub only relays, is left alone");
    // A path that climbs out of the repo is no longer that repo's file.
    const climb = `![g](${raw(`${REPO}/../../other/private/main/x.png`)})`;
    await withLocalImages(job(), climb);
    github.stop();
    assert.deepEqual(github.calls.map((c) => [c.url, c.auth]), [[raw("other/private/main/x.png"), null]]);
  }

  {
    // An issue body can hold any HTML, so only a signed link on GitHub's own host is followed.
    const github = fakeGitHub(img(`https://example.com/67-${guid(6)}.png?jwt=x`) + img(`https://private-user-images.githubusercontent.com.example.com/1/2-${guid(6)}.png`), {});
    await withLocalImages(job(), `![a](${asset(6)})`);
    github.stop();
    assert.deepEqual(github.calls.map((c) => c.url), [asset(6)]);
  }

  {
    const github = fakeGitHub(null, {});
    const out = await withLocalImages(job(), `![a](${asset(1)})`);
    github.stop();
    assert.ok(out.startsWith(`![a](${asset(1)}) (the factory could not download this image: GitHub GET /repos/${REPO}/issues/7 answered 404`), "an issue the App can't read leaves the link too");
    assert.ok(!out.includes("## Images"));
  }

  {
    const github = fakeGitHub(img(signed(1)), { [signed(1)]: {} });
    const text = `![a](${asset(1)})`;
    assert.equal(await withLocalImages(job(null), text), text, "a task written on the Board is as before");
    github.stop();
    assert.equal(github.calls.length + github.reads.length, 0);
  }

  console.log("issue images regressions passed");
} finally {
  boardRuntime.issueImages = original;
  for (const key of used) if (existsSync(join(ATTACHMENTS_DIR, key))) rmSync(join(ATTACHMENTS_DIR, key), { recursive: true });
}
