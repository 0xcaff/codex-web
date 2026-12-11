import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";

type BrowserDownload = {
  fileName: string;
  open: () => Readable | Promise<Readable>;
  expiry: ReturnType<typeof setTimeout>;
};

function attachmentHeader(fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(fileName.toWellFormed()).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function registerBrowserDownloads(app: FastifyInstance) {
  const pending = new Map<string, BrowserDownload>();

  app.get<{ Params: { id: string } }>(
    "/__backend/download/:id",
    { exposeHeadRoute: false },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { id } = request.params;
      const download = pending.get(id);
      if (!download) return reply.code(404).send();
      pending.delete(id);
      clearTimeout(download.expiry);

      const stream = await download.open();
      return reply
        .type("application/octet-stream")
        .header("Content-Disposition", attachmentHeader(download.fileName))
        .send(stream);
    },
  );

  return function prepareBrowserDownload(
    fileName: string,
    open: BrowserDownload["open"],
  ) {
    const downloadId = randomUUID();
    const expiry = setTimeout(() => pending.delete(downloadId), 60_000);
    expiry.unref();
    pending.set(downloadId, { fileName, open, expiry });
    return { path: fileName, downloadId };
  };
}
