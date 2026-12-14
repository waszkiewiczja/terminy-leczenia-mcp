import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

test("Vercel: tylko jawne trasy i zachowanie ścieżki funkcji", async () => {
  const settings = JSON.parse(
    await readFile(new URL("../vercel.json", import.meta.url), "utf8"),
  );
  assert.equal(settings.framework, null);
  assert.equal(settings.outputDirectory, ".vercel-static");
  assert.match(settings.buildCommand, /\.vercel-static/);
  assert.equal(settings.build.env.NODEJS_HELPERS, "0");
  assert.equal(settings.env.NODEJS_HELPERS, "0");
  assert.equal(settings.functions["api/server.ts"].maxDuration, 30);
  assert.deepEqual(settings.rewrites, [
    { source: "/mcp", destination: "/api/server" },
    { source: "/health", destination: "/api/server" },
  ]);
  assert.deepEqual(settings.routes, [
    {
      src: "^/mcp$",
      continue: true,
      transforms: [{ type: "request.path", op: "set", args: "/mcp" }],
    },
    {
      src: "^/health$",
      continue: true,
      transforms: [{ type: "request.path", op: "set", args: "/health" }],
    },
  ]);
});

test("Vercel: eksport Express obsługuje surowe HTTP i nie ufa ścieżkom klienta", async (t) => {
  const previous = {
    VERCEL_URL: process.env.VERCEL_URL,
    MCP_ALLOWED_HOSTS: process.env.MCP_ALLOWED_HOSTS,
    MCP_ALLOWED_ORIGINS: process.env.MCP_ALLOWED_ORIGINS,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  };
  process.env.VERCEL_URL = "deployment-unique.vercel.app";
  process.env.MCP_ALLOWED_HOSTS = "public.example, preview.example";
  process.env.MCP_ALLOWED_ORIGINS = "";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    assert.equal(
      String(input),
      "https://terminy-leczenia-nfz.pl/dane/meta.json",
    );
    upstreamCalls++;
    return Response.json({ services: ["PORADNIA KARDIOLOGICZNA"] });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let entry: typeof import("../api/server.js");
  try {
    entry = await import("../api/server.js");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(entry.config.api.bodyParser, false);

  const server = createServer(entry.default);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const port = (server.address() as AddressInfo).port;

  function send(
    path: string,
    options: { method?: string; host?: string; body?: string } = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: options.method ?? "GET",
          headers: {
            host: options.host ?? "deployment-unique.vercel.app",
            ...(options.body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "content-length": Buffer.byteLength(options.body),
                }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(options.body);
    });
  }

  // These are the origin-form URLs seen by Express after request.path
  // transforms, not synthetic absolute URLs or a guessed rewrite parameter.
  const health = await send("/health?probe=1");
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { status: "ok" });
  assert.equal((await send("/health", { host: "public.example" })).status, 200);
  assert.equal(
    (await send("/health", { host: "preview.example" })).status,
    200,
  );
  assert.equal((await send("/health", { host: "localhost:3000" })).status, 200);
  assert.equal(
    (await send("/health", { host: "other.vercel.app" })).status,
    403,
  );
  assert.equal(
    (await send("/health", { host: "evil.public.example" })).status,
    403,
  );
  assert.equal((await send("/mcp?probe=1")).status, 405);

  for (const path of [
    "/api/server",
    "/api/server?path=/mcp",
    "/api/server?__route=mcp",
    "/api/server/mcp",
    "/unknown?path=/health",
    "/mcp/extra",
  ]) {
    assert.equal((await send(path)).status, 404, path);
  }

  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const valid = await send("/mcp?probe=1", { method: "POST", body: rpc });
  assert.equal(valid.status, 200);
  assert.ok(Array.isArray(JSON.parse(valid.body).result.tools));
  assert.equal((await send("/mcp", { method: "POST", body: "{" })).status, 400);
  assert.equal(
    (await send("/mcp", { method: "POST", body: "[]" })).status,
    400,
  );
  const limitBody = rpc.padEnd(16 * 1024, " ");
  assert.equal(
    (await send("/mcp", { method: "POST", body: limitBody })).status,
    200,
  );
  assert.equal(
    (await send("/mcp", { method: "POST", body: `${limitBody} ` })).status,
    413,
  );
  const search = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "search_services", arguments: { query: "kardiolog" } },
  });
  for (let i = 0; i < 2; i++) {
    const result = await send("/mcp", { method: "POST", body: search });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).result.isError, undefined);
    assert.ok(
      JSON.parse(result.body).result.structuredContent.services.length > 0,
    );
  }
  assert.equal(upstreamCalls, 1); // The catalog is cached, not a rate-limit store.
});
