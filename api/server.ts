import { createApp } from "../src/server.js";

// VERCEL_URL identifies this deployment only. Aliases must be configured
// explicitly in MCP_ALLOWED_HOSTS; never derive the allowlist from a request.
const allowedHosts = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  ...(process.env.MCP_ALLOWED_HOSTS ?? "").split(","),
  ...(process.env.VERCEL_URL ? [process.env.VERCEL_URL] : []),
];

// Also request raw bodies when hosted by a runtime supporting this setting.
// Vercel's Node runtime skips helpers for Express exports; NODEJS_HELPERS=0
// in vercel.json also disables them when Vercel builds the function.
export const config = { api: { bodyParser: false } };

const app = createApp({
  allowedHosts,
  // The local HTTP limiter keys on the proxy socket and is not distributed.
  // A separate Vercel WAF rule is required for total protocol traffic.
  disableLocalHttpRateLimit: true,
});

export default app;
