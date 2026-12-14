import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "node:http";
import { createApp, createMcpServer } from "./server.js";

async function main(): Promise<void> {
  if (process.argv.slice(2).includes("--stdio")) {
    const server = createMcpServer();
    const stop = () => {
      void server.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.stdin.once("end", stop);
    await server.connect(new StdioServerTransport());
    return;
  }

  const portValue = process.env.PORT ?? "3000";
  if (!/^\d+$/.test(portValue) || Number(portValue) > 65535) {
    throw new Error("PORT musi być liczbą całkowitą od 0 do 65535.");
  }
  const host = process.env.MCP_HOST || "127.0.0.1";
  const httpServer = createServer(
    {
      headersTimeout: 10_000,
      requestTimeout: 20_000,
      connectionsCheckingInterval: 1_000,
    },
    createApp(),
  );
  httpServer.listen(Number(portValue), host);
  httpServer.once("error", () => {
    console.error("Nie udało się uruchomić serwera HTTP.");
    process.exitCode = 1;
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Let in-flight responses finish, but do not wait indefinitely on shutdown.
    const deadline = setTimeout(() => httpServer.closeAllConnections(), 10_000);
    deadline.unref();
    httpServer.close((error) => {
      clearTimeout(deadline);
      if (error) process.exitCode = 1;
    });
    httpServer.closeIdleConnections();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main().catch(() => {
  // stdout is reserved exclusively for MCP when using --stdio.
  console.error("Nie udało się uruchomić serwera MCP. Sprawdź konfigurację.");
  process.exitCode = 1;
});
