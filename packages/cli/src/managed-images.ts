import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserContent } from "@mu-agent/agent";
import { z } from "zod";

export const positionedImages = z
  .array(
    z
      .object({
        path: z.string().min(1).max(4096),
        offset: z.number().int().nonnegative(),
      })
      .strict(),
  )
  .min(1)
  .max(20);
export type PositionedImages = z.infer<typeof positionedImages>;

// Workers acknowledge after reading the files. Never put base64 on the command line or in the roster.
export async function withManagedImages(
  content: UserContent[] | undefined,
  send: (images?: PositionedImages) => Promise<void>,
): Promise<void> {
  if (!content?.some((block) => block.type === "image")) return send();
  if (content.filter((block) => block.type === "image").length > 20)
    throw new Error("Attach at most 20 images per message.");
  const dir = await mkdtemp(join(tmpdir(), "mu-images-"));
  try {
    let offset = 0;
    const images: PositionedImages = [];
    for (const block of content) {
      if (block.type === "text") {
        offset += block.text.length;
        continue;
      }
      const path = join(dir, String(images.length));
      await writeFile(path, Buffer.from(block.data, "base64"), { mode: 0o600 });
      images.push({ path, offset });
    }
    await send(images);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
