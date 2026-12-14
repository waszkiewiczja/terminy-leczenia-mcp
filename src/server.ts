import express, { type ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  PROVINCES,
  resolveProvince,
  searchQueues,
  searchServices,
} from "./domain.js";

const INCOMPLETE_NOTICE =
  "Wyniki mogą być niepełne lub nieaktualne. Potwierdź informacje u świadczeniodawcy i w źródle danych.";

export interface ServerOptions {
  dependencies?: {
    searchServices?: (
      query: string,
    ) => Promise<Array<{ name: string; source: string; code?: string }>>;
    searchQueues?: (input: {
      service: string;
      province: string;
    }) => Promise<Record<string, unknown>>;
  };
}

export interface AppOptions extends ServerOptions {
  /** Exact HTTP(S) origins; defaults to the comma-separated MCP_ALLOWED_ORIGINS. */
  allowedOrigins?: readonly string[];
  /** Allowed Host hostnames; defaults to loopback and MCP_ALLOWED_HOSTS. */
  allowedHosts?: readonly string[];
  rateLimit?: { windowMs?: number; limit?: number };
  maxConcurrentRequests?: number;
  disableLocalHttpRateLimit?: boolean;
}

const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function success(data: Record<string, unknown>) {
  const structuredContent = { ...data, notice: INCOMPLETE_NOTICE };
  return {
    structuredContent,
    content: [
      { type: "text" as const, text: JSON.stringify(structuredContent) },
    ],
  };
}

function sourceError() {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text:
          "Nie udało się pobrać danych. Sprawdź parametry i spróbuj ponownie później. " +
          INCOMPLETE_NOTICE,
      },
    ],
  };
}

class BusyError extends Error {}

function toolError(error: unknown) {
  return error instanceof BusyError
    ? {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: "Serwer jest zajęty. Spróbuj ponownie później.",
          },
        ],
      }
    : sourceError();
}

/** A new MCP server must be created for each stateless HTTP request. */
export function createMcpServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "terminy-leczenia", version: "1.0.0" });
  const services = options.dependencies?.searchServices ?? searchServices;
  const queues = options.dependencies?.searchQueues ?? searchQueues;

  server.registerTool(
    "list_provinces",
    {
      description:
        "Zwraca 16 województw i ich kody NFZ; kod lub nazwy można użyć w search_queues.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        provinces: z.array(
          z.object({ code: z.string(), name: z.string(), cezName: z.string() }),
        ),
        notice: z.string(),
      }),
      annotations: { ...annotations, openWorldHint: false },
    },
    async () => success({ provinces: PROVINCES }),
  );

  server.registerTool(
    "search_services",
    {
      description:
        "Wyszukuje w katalogu świadczenia według fragmentu nazwy. Maksymalnie 50 pozycji. Użyj dokładnej nazwy wyniku w search_queues, aby prawidłowo wybrać źródło NFZ lub CeZ.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(2)
            .max(100)
            .describe("Fragment nazwy świadczenia, np. kardiolog"),
        })
        .strict(),
      outputSchema: z.object({
        services: z.array(
          z.object({
            name: z.string(),
            source: z.string(),
            code: z.string().optional(),
          }),
        ),
        notice: z.string(),
      }),
      annotations,
    },
    async ({ query }) => {
      try {
        return success({ services: await services(query) });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "search_queues",
    {
      description:
        "Wyszukuje terminy dla jednego świadczenia i województwa, tylko dla przypadku stabilnego. Pobiera maksymalnie pierwszą stronę każdego źródła; pola partial i sources informują o kolejnych stronach i błędach. Nie gwarantuje najwcześniejszego terminu spośród wszystkich stron. Potwierdź dostępność w placówce.",
      inputSchema: z
        .object({
          service: z
            .string()
            .trim()
            .min(2)
            .max(200)
            .describe("Najlepiej dokładna nazwa z search_services"),
          province: z
            .string()
            .trim()
            .min(2)
            .max(100)
            .describe(
              "Nazwa województwa lub dwucyfrowy kod NFZ z list_provinces",
            ),
        })
        .strict(),
      outputSchema: z.object({
        result: z.record(z.string(), z.unknown()),
        notice: z.string(),
      }),
      annotations,
    },
    async ({ service, province }) => {
      try {
        resolveProvince(province);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Nieznane województwo. Użyj list_provinces, aby zobaczyć dostępne nazwy i kody.",
            },
          ],
        };
      }
      try {
        const result = await queues({ service, province });
        return {
          ...success({ result }),
          ...(result.allSourcesFailed === true ? { isError: true } : {}),
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
}

function allowedOrigins(values: readonly string[]): Set<string> {
  const origins = new Set<string>();
  for (const value of values) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(
        "MCP_ALLOWED_ORIGINS musi zawierać poprawne originy HTTP(S).",
      );
    }
    // Reject wildcards, credentials, paths, opaque origins and noncanonical values.
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.origin !== value ||
      url.username ||
      url.password ||
      value.includes("*")
    ) {
      throw new Error(
        "MCP_ALLOWED_ORIGINS musi zawierać dokładne originy HTTP(S), bez ścieżek i wildcardów.",
      );
    }
    origins.add(value);
  }
  return origins;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} musi być dodatnią liczbą całkowitą.`);
  }
  return value;
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  // Never trust forwarded client IPs by default. Behind a reverse proxy, configure
  // exact trusted proxy hops/networks explicitly AND enforce limits at the edge.
  app.set("trust proxy", false);
  app.disable("x-powered-by");

  const origins = allowedOrigins(
    options.allowedOrigins ??
      (process.env.MCP_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
  );
  const hosts = new Set(
    (
      options.allowedHosts ?? [
        "localhost",
        "127.0.0.1",
        "[::1]",
        ...(process.env.MCP_ALLOWED_HOSTS ?? "").split(","),
      ]
    )
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const host of hosts) {
    try {
      const url = new URL(`http://${host}`);
      if (
        url.hostname !== host ||
        host.includes("*") ||
        url.username ||
        url.password ||
        url.port ||
        url.pathname !== "/"
      )
        throw new Error();
    } catch {
      throw new Error(
        "MCP_ALLOWED_HOSTS musi zawierać nazwy hostów bez portów ani ścieżek.",
      );
    }
  }
  const maxConcurrent = positiveInteger(
    options.maxConcurrentRequests ?? 10,
    "maxConcurrentRequests",
  );
  const limit = positiveInteger(
    options.rateLimit?.limit ?? 120,
    "rateLimit.limit",
  );
  const windowMs = positiveInteger(
    options.rateLimit?.windowMs ?? 60_000,
    "rateLimit.windowMs",
  );
  let activeRequests = 0;
  let activeWork = 0;
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    if (activeWork >= maxConcurrent) throw new BusyError();
    activeWork += 1;
    try {
      return await work();
    } finally {
      activeWork -= 1;
    }
  };
  const serverOptions: ServerOptions = {
    dependencies: {
      searchServices: (query) =>
        guard(() =>
          (options.dependencies?.searchServices ?? searchServices)(query),
        ),
      searchQueues: (input) =>
        guard(() =>
          (options.dependencies?.searchQueues ?? searchQueues)(input),
        ),
    },
  };

  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.vary("Origin");
    const rawHost = req.get("Host");
    try {
      if (!rawHost || /[\s/@?#\\]/.test(rawHost)) throw new Error();
      const url = new URL(`http://${rawHost}`);
      if (!hosts.has(url.hostname.toLowerCase())) throw new Error();
    } catch {
      res.status(403).json({ error: "Host niedozwolony." });
      return;
    }
    next();
  });

  app.use((req, res, next) => {
    const origin = req.get("Origin");
    if (origin !== undefined) {
      if (!origins.has(origin)) {
        res.status(403).json({ error: "Origin niedozwolony." });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Expose-Headers",
        "Mcp-Session-Id, Mcp-Protocol-Version, Retry-After",
      );
    }
    next();
  });

  // Default express-rate-limit keying keeps IPv6 subnet protection. Its memory
  // store and the concurrency counter are per process/instance, not distributed.
  if (!options.disableLocalHttpRateLimit)
    app.use(
      "/mcp",
      rateLimit({
        windowMs,
        limit,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        validate: { xForwardedForHeader: false, forwardedHeader: false },
        message: { error: "Zbyt wiele żądań. Spróbuj ponownie później." },
      }),
    );

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // HTTP requests and ongoing source operations have separate limits. The
  // source-operation guard is held even after the client disconnects.
  const limitConcurrent: express.RequestHandler = (_req, res, next) => {
    if (activeRequests >= maxConcurrent) {
      res.setHeader("Retry-After", "1");
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Serwer jest zajęty." },
        id: null,
      });
      return;
    }
    activeRequests += 1;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        activeRequests -= 1;
      }
    };
    res.once("finish", release);
    res.once("close", release);
    next();
  };

  app.options("/mcp", (req, res) => {
    if (req.get("Origin") === undefined) {
      res.setHeader("Allow", "POST, OPTIONS");
      res.sendStatus(204);
      return;
    }
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID",
    );
    res.sendStatus(204);
  });

  app.post(
    "/mcp",
    (req, res, next) => {
      // Do not let the SDK re-read an unbounded body with a misleading MIME type.
      if (!req.is("application/json")) {
        res.status(415).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Wymagany Content-Type: application/json.",
          },
          id: null,
        });
        return;
      }
      next();
    },
    (req, res, next) => {
      // A hard deadline, not an idle timeout: trickling bytes cannot extend it.
      const timer = setTimeout(() => {
        if (!req.complete && !res.headersSent) {
          res.setHeader("Connection", "close");
          res.status(408).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Upłynął czas odbioru żądania." },
            id: null,
          });
        }
      }, 15_000);
      timer.unref();
      req.once("end", () => clearTimeout(timer));
      res.once("close", () => clearTimeout(timer));
      next();
    },
    express.json({ limit: "16kb" }),
    limitConcurrent,
    async (req, res) => {
      // JSON-RPC batching is not part of current MCP and would bypass request limits.
      if (req.body === undefined) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Brak treści JSON." },
          id: null,
        });
        return;
      }
      if (Array.isArray(req.body)) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32600,
            message: "Żądania zbiorcze nie są obsługiwane.",
          },
          id: null,
        });
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = createMcpServer(serverOptions);
      const connected = server.connect(transport);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        // Do not close the server until connect() has settled; never close merely
        // because handleRequest() returned while the response is still in flight.
        void connected
          .catch(() => undefined)
          .then(() => server.close())
          .catch(() => undefined);
      };
      res.once("finish", cleanup);
      res.once("close", cleanup);

      try {
        await connected;
        if (res.destroyed) {
          cleanup();
          return;
        }
        await transport.handleRequest(req, res, req.body);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Błąd serwera MCP." },
            id: null,
          });
        } else if (!res.destroyed) {
          res.destroy();
        }
        cleanup();
      }
    },
  );

  // There is no standalone SSE stream or session to terminate in this mode.
  app.all("/mcp", (_req, res) => {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Metoda nieobsługiwana w trybie bezstanowym.",
      },
      id: null,
    });
  });

  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    _next,
  ) => {
    if (res.headersSent || res.destroyed) {
      if (!res.destroyed) res.destroy();
      return;
    }
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? (error as { status?: unknown }).status
        : undefined;
    const code =
      status === 413 ? 413 : status === 400 ? 400 : status === 415 ? 415 : 500;
    res.status(code).json({
      jsonrpc: "2.0",
      error: {
        code: code === 400 ? -32700 : -32000,
        message:
          code === 413
            ? "Żądanie przekracza 16 KB."
            : code === 400
              ? "Niepoprawny JSON."
              : "Nie można przetworzyć żądania.",
      },
      id: null,
    });
  };
  app.use(handleError);
  return app;
}
