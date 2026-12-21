import { PICTURE_MAX_BYTES, pictureTypeOf } from "@pdmux/core";
import type { Plugin } from "vite";

/**
 * The server and the host behind it, as far as a picture sees them: the route's own address, the rule on what the bytes
 * are and how many, and a path as the agent names one. What was stored is read back at `/stored/<n>`, so that a spec can
 * compare it byte for byte: a browser does not tell Playwright the body of an upload.
 */
export function pictureHost(): Plugin {
  const stored: { bytes: Buffer; asked: string }[] = [];
  return {
    name: "picture-host",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", "http://host");
        const json = (status: number, body: unknown): void => {
          response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify(body));
        };
        if (request.method === "POST" && /^\/api\/terminal\/[^/]+\/sessions\/picture$/.test(url.pathname)) {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => void chunks.push(chunk));
          request.on("end", () => {
            const bytes = Buffer.concat(chunks);
            const type = pictureTypeOf(bytes);
            if (bytes.length > PICTURE_MAX_BYTES) return json(413, { error: { code: "PICTURE_TOO_LARGE", message: "too large" } });
            if (!type) return json(415, { error: { code: "PICTURE_TYPE_UNSUPPORTED", message: "not a picture" } });
            const at = stored.push({ bytes, asked: `${url.pathname}${url.search}` });
            json(200, { path: `/home/ann/.cache/pdmux-images/${at}.${type === "jpeg" ? "jpg" : type}`, width: 1, height: 1, bytes: bytes.length });
          });
          return;
        }
        const read = /^\/stored\/(\d+)$/.exec(url.pathname);
        if (read) {
          const one = stored[Number(read[1]) - 1];
          if (!one) return json(404, {});
          response.writeHead(200, { "content-type": "application/octet-stream", "x-asked": one.asked });
          return void response.end(one.bytes);
        }
        next();
      });
    },
  };
}
