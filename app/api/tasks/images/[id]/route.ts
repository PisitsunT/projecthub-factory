import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { taskImages } from "@/db/schema";
import { JOB_IMAGE_TYPES } from "@/lib/new-job-schema";

/** One image a Board task embeds; the proxy lets only the owner through. An id is never reused, so its URL always means the same image. */
export async function GET(_request: Request, { params }: RouteContext<"/api/tasks/images/[id]">) {
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) return Response.json({ error: "invalid image" }, { status: 400 });
  const [image] = await db.select({ bytes: taskImages.bytes, contentType: taskImages.content_type }).from(taskImages).where(eq(taskImages.id, id.data));
  if (!image || !(JOB_IMAGE_TYPES as readonly string[]).includes(image.contentType)) return Response.json({ error: "no such image" }, { status: 404 });
  return new Response(new Uint8Array(image.bytes), {
    headers: { "Content-Type": image.contentType, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000, immutable" },
  });
}
