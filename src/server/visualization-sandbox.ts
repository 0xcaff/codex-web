import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const upstream = "https://web-sandbox.oaiusercontent.com";
const assetPath = /^\/assets\/[a-zA-Z0-9_-]+\.(?:js|css)$/;

type VisualizationSandboxOrigins = {
  appOrigin: URL;
  sandboxOrigin: URL;
};

export function registerVisualizationSandbox(
  app: FastifyInstance,
): VisualizationSandboxOrigins | undefined {
  const configured = process.env.CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN;
  const appOrigin = configured
    ? readOrigin("CODEX_WEB_PUBLIC_ORIGIN")
    : undefined;
  const sandboxOrigin = configured
    ? readOrigin("CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN")
    : undefined;

  if (appOrigin && sandboxOrigin) {
    if (appOrigin.hostname === sandboxOrigin.hostname) {
      throw new Error("The visualization sandbox requires a separate hostname");
    }

    app.addHook("onRequest", async (request, reply) => {
      if (request.raw.headers.host?.toLowerCase() === sandboxOrigin.host) {
        return serveSandbox(request, reply, appOrigin);
      }
      if (
        request.headers.origin &&
        request.headers.origin !== appOrigin.origin
      ) {
        return reply.code(403).send();
      }
    });
  }

  app.get("/__backend/visualization-config.js", async (_request, reply) => {
    return reply
      .type("text/javascript")
      .header("Cache-Control", "no-store")
      .send(
        appOrigin && sandboxOrigin
          ? `if (location.origin === ${JSON.stringify(appOrigin.origin)}) window.__CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN__ = ${JSON.stringify(sandboxOrigin.origin)};`
          : "",
      );
  });

  return appOrigin && sandboxOrigin ? { appOrigin, sandboxOrigin } : undefined;
}

function readOrigin(name: string): URL {
  const value = process.env[name];
  const url = value == null ? null : URL.parse(value);
  const loopback =
    url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${name} must be an HTTPS origin (HTTP is allowed on loopback)`,
    );
  }
  return url;
}

async function serveSandbox(
  request: FastifyRequest,
  reply: FastifyReply,
  appOrigin: URL,
): Promise<FastifyReply> {
  const url = new URL(request.url, upstream);
  const isDocument =
    url.pathname === "/" && url.searchParams.get("app") === "skybridge";
  const isAsset = assetPath.test(url.pathname) && url.search === "";
  if (request.method !== "GET" || (!isDocument && !isAsset)) {
    return reply.code(404).send();
  }

  // The desktop protocol uses these same public assets without forwarding browser
  // credentials. Keep this origin limited to the sandbox document and its assets.
  const target = new URL(upstream);
  target.pathname = isDocument ? "/mcp-app.html" : url.pathname;
  let response: Response;
  try {
    response = await fetch(target, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    request.log.warn({ err: error }, "Visualization sandbox request failed");
    return reply.code(502).send();
  }
  if (!response.ok || response.body == null) {
    await response.body?.cancel();
    return reply.code(response.status === 404 ? 404 : 502).send();
  }

  const type = isDocument
    ? "text/html"
    : url.pathname.endsWith(".js")
      ? "text/javascript"
      : "text/css";
  reply
    .type(type)
    .header("X-Content-Type-Options", "nosniff")
    .header("Referrer-Policy", "no-referrer");
  if (isDocument) {
    reply
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        `frame-ancestors ${appOrigin.origin}; frame-src 'self' data: blob:; sandbox allow-scripts allow-same-origin; object-src 'none'; base-uri 'none'; form-action 'none'`,
      )
      .header(
        "Permissions-Policy",
        "camera=(), microphone=(), storage-access=()",
      );
  } else {
    reply.header("Cache-Control", "public, max-age=3600");
  }
  return reply.send(response.body);
}
