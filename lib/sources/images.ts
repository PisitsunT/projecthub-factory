import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const ATTACHMENTS_DIR = join(/* turbopackIgnore: true */ homedir(), ".cache/projecthub-factory/attachments");

export type LoadedImage = { contentType: string; bytes: Uint8Array };

/**
 * Saves the images that text embeds, found by `pattern` (its second group is the link), into `dir` and points
 * the text at the files, with a list the agent is told to open first. A file already saved is
 * reused, so a relaunch costs nothing. An image that cannot be loaded keeps its link and a note; it
 * never blocks the launch.
 */
export async function saveImages(text: string, { pattern, dir, load }: { pattern: RegExp; dir: string; load: (link: string) => Promise<LoadedImage> }) {
  const links = [...new Set([...text.matchAll(pattern)].map((m) => m[2]!))].slice(0, MAX_IMAGES);
  if (links.length === 0) return text;
  // Only the runner saves images; the panel bundles this file but never writes here.
  await mkdir(/* turbopackIgnore: true */ dir, { recursive: true });
  const existing = await readdir(/* turbopackIgnore: true */ dir);
  const saved = new Map<string, string>();
  const failed = new Map<string, string>();
  for (const link of links) {
    const name = createHash("sha256").update(link).digest("hex").slice(0, 16);
    const have = existing.find((f) => f.startsWith(`${name}.`));
    if (have) {
      saved.set(link, join(/* turbopackIgnore: true */ dir, have));
      continue;
    }
    try {
      const { contentType, bytes } = await load(link);
      const ext = IMAGE_TYPES[contentType];
      if (!ext) throw new Error("not a PNG, JPEG, WebP or GIF image");
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("larger than 10 MB");
      const path = join(/* turbopackIgnore: true */ dir, `${name}.${ext}`);
      await writeFile(path, bytes);
      saved.set(link, path);
    } catch (error) {
      failed.set(link, error instanceof Error ? error.message : String(error));
    }
  }
  const rewritten = text.replace(pattern, (whole, _before: string, link: string) => {
    const path = saved.get(link);
    if (path) return `[image: ${path}]`;
    const reason = failed.get(link);
    return reason ? `${whole} (the factory could not download this image: ${reason})` : whole;
  });
  if (saved.size === 0) return rewritten;
  return [
    rewritten,
    "",
    "## Images",
    "",
    `This text refers to ${saved.size === 1 ? "an image" : `${saved.size} images`}, saved on this machine. Open each one with the Read tool before you start; they are part of the spec.`,
    "",
    ...[...new Set(saved.values())].map((path) => `- ${path}`),
  ].join("\n");
}
