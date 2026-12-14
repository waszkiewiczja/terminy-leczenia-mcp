import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, type AppOptions } from "../src/server.js";

async function start(t: TestContext, options: AppOptions = {}) {
  const server = createServer(
    createApp({
      allowedOrigins: [],
      ...options,
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  return {
    base,
    async connect() {
      const client = new Client({ name: "test-client", version: "1.0.0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp`)),
      );
      return client;
    },
  };
}

function rpc(
  method: string,
  params: Record<string, unknown>,
  id = 1,
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  };
}

function checkResult(result: {
  structuredContent?: Record<string, unknown>;
  content: unknown;
  isError?: boolean;
}) {
  assert.notEqual(result.isError, true);
  assert.ok(result.structuredContent);
  assert.match(String(result.structuredContent.notice), /niepełne/i);
  assert.ok(Array.isArray(result.content));
  const text = result.content[0] as { type: string; text: string };
  assert.equal(text.type, "text");
  assert.deepEqual(JSON.parse(text.text), result.structuredContent);
}

test("SDK: handshake, wykaz narzędzi, strukturalne wyniki i przekazanie parametrów", async (t) => {
  const calls: unknown[] = [];
  const { base, connect } = await start(t, {
    dependencies: {
      searchServices: async (query) => {
        calls.push(["services", query]);
        return [{ name: "Kardiologia", source: "test", code: "123" }];
      },
      searchQueues: async (input) => {
        calls.push(["queues", input]);
        return { entries: [{ provider: "Przychodnia" }] };
      },
    },
  });
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.deepEqual(await health.json(), { status: "ok" });

  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "list_provinces",
    "search_queues",
    "search_services",
  ]);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.equal(tool.annotations?.idempotentHint, true);
    assert.ok(tool.outputSchema);
    if (tool.name !== "list_provinces")
      assert.equal(tool.inputSchema.additionalProperties, false);
  }

  const provinces = await client.callTool({ name: "list_provinces" });
  checkResult(provinces);
  assert.ok(provinces.structuredContent?.provinces);

  const services = await client.callTool({
    name: "search_services",
    arguments: { query: "  kardiolog  " },
  });
  checkResult(services);
  assert.deepEqual(services.structuredContent?.services, [
    { name: "Kardiologia", source: "test", code: "123" },
  ]);

  const queues = await client.callTool({
    name: "search_queues",
    arguments: { service: "  Kardiologia  ", province: "  mazowieckie " },
  });
  checkResult(queues);
  assert.deepEqual(queues.structuredContent?.result, {
    entries: [{ provider: "Przychodnia" }],
  });
  assert.deepEqual(calls, [
    ["services", "kardiolog"],
    ["queues", { service: "Kardiologia", province: "mazowieckie" }],
  ]);
});

test("SDK: walidacja długości, pustych i dodatkowych argumentów oraz błędy źródła", async (t) => {
  let calls = 0;
  const { connect } = await start(t, {
    dependencies: {
      searchServices: async () => {
        calls += 1;
        throw new Error("sekret ze źródła");
      },
      searchQueues: async () => {
        calls += 1;
        return {};
      },
    },
  });
  const client = await connect();
  await client.listTools();
  const invalid = [
    { name: "search_services", arguments: { query: " x " } },
    { name: "search_services", arguments: { query: "x".repeat(101) } },
    {
      name: "search_services",
      arguments: { query: "abc", province: "mazowieckie" },
    },
    {
      name: "search_queues",
      arguments: { service: "x".repeat(201), province: "śląskie" },
    },
    {
      name: "search_queues",
      arguments: { service: "ok", province: " ".repeat(4) },
    },
    {
      name: "search_queues",
      arguments: { service: "ok", province: "x".repeat(101) },
    },
    {
      name: "search_queues",
      arguments: { service: "ok", province: "śląskie", extra: true },
    },
    { name: "list_provinces", arguments: { extra: true } },
  ];
  for (const input of invalid) {
    const result = await client.callTool(input);
    assert.equal(result.isError, true, JSON.stringify(input));
  }
  assert.equal(calls, 0);
  const failed = await client.callTool({
    name: "search_services",
    arguments: { query: "test" },
  });
  assert.equal(failed.isError, true);
  assert.doesNotMatch(JSON.stringify(failed), /sekret ze źródła/);
  assert.match(JSON.stringify(failed), /niepełne/i);
  assert.equal(calls, 1);
});

test("SDK: błąd nieznanego województwa i awaria wszystkich źródeł", async (t) => {
  let calls = 0;
  const { connect } = await start(t, {
    dependencies: {
      searchQueues: async () => {
        calls++;
        return {
          allSourcesFailed: true,
          sources: { nfz: { status: "error" } },
        };
      },
    },
  });
  const client = await connect();
  await client.listTools();
  const invalid = await client.callTool({
    name: "search_queues",
    arguments: { service: "OKULIST", province: "nieistniejące" },
  });
  assert.equal(invalid.isError, true);
  assert.match(JSON.stringify(invalid), /Nieznane województwo/);
  assert.equal(calls, 0);
  const failed = await client.callTool({
    name: "search_queues",
    arguments: { service: "OKULIST", province: "07" },
  });
  assert.equal(failed.isError, true);
  assert.equal(
    (failed.structuredContent?.result as { allSourcesFailed?: boolean })
      ?.allSourcesFailed,
    true,
  );
  assert.equal(calls, 1);
});

test("HTTP: niedozwolony Host jest odrzucany niezależnie od Origin", async (t) => {
  const withHost = (base: string, host: string) =>
    new Promise<number>((resolve, reject) => {
      get(`${base}/health`, { headers: { host } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      }).on("error", reject);
    });
  const { base } = await start(t);
  assert.equal(await withHost(base, "rebind.example"), 403);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const configured = await start(t, { allowedHosts: ["public.example"] });
  assert.equal(await withHost(configured.base, "public.example:443"), 200);
  assert.throws(() => createApp({ allowedHosts: ["*.example"] }));
  assert.throws(() => createApp({ allowedHosts: ["example.com:3000"] }));
});

test("HTTP: domyślna odmowa Origin, jawna allowlista i CORS", async (t) => {
  const denied = await start(t);
  for (const origin of [
    "https://evil.example",
    "null",
    "http://localhost:3000",
  ]) {
    const response = await fetch(`${denied.base}/mcp`, {
      method: "GET",
      headers: { origin },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal((await fetch(`${denied.base}/mcp`)).status, 405);

  const allowed = await start(t, { allowedOrigins: ["https://known.example"] });
  const response = await fetch(`${allowed.base}/mcp`, {
    ...rpc("tools/list", {}),
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      origin: "https://known.example",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("access-control-allow-origin"),
    "https://known.example",
  );
  assert.match(response.headers.get("vary") ?? "", /origin/i);
  const preflight = await fetch(`${allowed.base}/mcp`, {
    method: "OPTIONS",
    headers: {
      origin: "https://known.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("access-control-allow-origin"),
    "https://known.example",
  );
  assert.match(
    preflight.headers.get("access-control-allow-headers") ?? "",
    /content-type/i,
  );
  assert.throws(() => createApp({ allowedOrigins: ["*"] }));
  assert.throws(() => createApp({ allowedOrigins: ["https://*.example"] }));
  assert.throws(() =>
    createApp({ allowedOrigins: ["https://known.example/path"] }),
  );
});

test("HTTP: limit na adres IP ignoruje podszywanie się przez nagłówki proxy", async (t) => {
  const { base } = await start(t, {
    rateLimit: { limit: 2, windowMs: 60_000 },
  });
  for (const spoofed of ["192.0.2.1", "192.0.2.2"]) {
    const response = await fetch(`${base}/mcp`, {
      headers: { "x-forwarded-for": spoofed },
    });
    assert.equal(response.status, 405);
  }
  const blocked = await fetch(`${base}/mcp`, {
    headers: { "x-forwarded-for": "192.0.2.3" },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("cache-control"), "no-store");
});

test("HTTP: CORS udostępnia Retry-After także dla lokalnego limitu HTTP", async (t) => {
  const { base } = await start(t, {
    allowedOrigins: ["https://known.example"],
    rateLimit: { limit: 1, windowMs: 60_000 },
  });
  const headers = { origin: "https://known.example" };
  assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
  const response = await fetch(`${base}/mcp`, { headers });
  assert.equal(response.status, 429);
  assert.equal(
    response.headers.get("access-control-allow-origin"),
    headers.origin,
  );
  assert.match(
    response.headers.get("access-control-expose-headers") ?? "",
    /retry-after/i,
  );
  assert.ok(response.headers.get("retry-after"));
});

test("HTTP: metody, ograniczenie ciała, niepoprawny JSON i brak batchingu", async (t) => {
  const { base } = await start(t);
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  assert.equal((await fetch(`${base}/mcp`, { method: "DELETE" })).status, 405);
  const badType = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json-evil" },
    body: "{}",
  });
  assert.equal(badType.status, 415);
  const malformed = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  const oversized = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: "x".repeat(17_000) }),
  });
  assert.equal(oversized.status, 413);
  const batch = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "[]",
  });
  assert.equal(batch.status, 400);
});

test("HTTP: limit współbieżności zwalnia miejsce po zakończeniu odpowiedzi", async (t) => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { base } = await start(t, {
    maxConcurrentRequests: 1,
    dependencies: {
      searchServices: async () => {
        enter();
        await gate;
        return [];
      },
    },
  });
  try {
    const pending = fetch(
      `${base}/mcp`,
      rpc("tools/call", {
        name: "search_services",
        arguments: { query: "test" },
      }),
    );
    await entered;
    const busy = await fetch(`${base}/mcp`, rpc("tools/list", {}, 2));
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "1");
    release();
    const completed = await pending;
    assert.equal(completed.status, 200);
    await completed.json();
    assert.equal(
      (await fetch(`${base}/mcp`, rpc("tools/list", {}, 3))).status,
      200,
    );
  } finally {
    release();
  }
});

test(
  "HTTP: rozłączenie klienta zwalnia limit współbieżności",
  { timeout: 5000 },
  async (t) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { base } = await start(t, {
      maxConcurrentRequests: 1,
      dependencies: {
        searchServices: async () => {
          enter();
          await gate;
          return [];
        },
      },
    });
    const controller = new AbortController();
    try {
      const pending = fetch(`${base}/mcp`, {
        ...rpc("tools/call", {
          name: "search_services",
          arguments: { query: "test" },
        }),
        signal: controller.signal,
      });
      const aborted = assert.rejects(pending);
      await entered;
      controller.abort();
      await aborted;
      let status = 503;
      for (let i = 0; i < 50 && status === 503; i += 1) {
        status = (await fetch(`${base}/mcp`)).status;
        if (status === 503)
          await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(status, 405);
    } finally {
      release();
    }
  },
);

test(
  "SDK stdio: handshake i wywołanie narzędzia bez obcych danych na stdout",
  { timeout: 10_000 },
  async (t) => {
    const client = new Client({ name: "test-stdio", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        "tsx",
        fileURLToPath(new URL("../src/index.ts", import.meta.url)),
        "--stdio",
      ],
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      stderr: "pipe",
    });
    const protocolErrors: Error[] = [];
    client.onerror = (error) => {
      protocolErrors.push(error);
    };
    t.after(() => client.close());
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 3);
    const result = await client.callTool({
      name: "list_provinces",
      arguments: {},
    });
    checkResult(result);
    assert.deepEqual(protocolErrors, []);
  },
);

test(
  "HTTP: rozłączenie nie zwalnia limitu trwającej pracy źródła",
  { timeout: 5000 },
  async (t) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { base, connect } = await start(t, {
      maxConcurrentRequests: 1,
      dependencies: {
        searchServices: async () => {
          calls++;
          enter();
          await gate;
          return [];
        },
      },
    });
    const client = await connect();
    await client.listTools();
    const controller = new AbortController();
    try {
      const pending = fetch(`${base}/mcp`, {
        ...rpc("tools/call", {
          name: "search_services",
          arguments: { query: "test" },
        }),
        signal: controller.signal,
      });
      const aborted = assert.rejects(pending);
      await entered;
      controller.abort();
      await aborted;
      const busy = await client.callTool({
        name: "search_services",
        arguments: { query: "test" },
      });
      assert.equal(busy.isError, true);
      assert.match(JSON.stringify(busy), /zajęty/);
      assert.equal(calls, 1);
    } finally {
      release();
    }
  },
);
