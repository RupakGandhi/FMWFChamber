import { startMailScheduler } from "../programDelivery";
import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { warmDb } from "../db";
import { registerFileRoutes } from "../fileRoutes";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
    if (process.env.NODE_ENV === "production") startMailScheduler();
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  // Open the DB pool immediately on boot so a cold process start pays the
  // connection cost before serving requests, not on whichever request lands
  // first (see warmDb's doc comment for the incident this addresses).
  warmDb();

  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  // OAuth callback under /api/oauth/callback
  registerOAuthRoutes(app);
  registerFileRoutes(app);
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
      onError({ path, error }) {
        console.error(`[tRPC] ${path ?? "<no-path>"}:`, error.message);
        let cause: unknown = error.cause;
        let depth = 0;
        while (cause instanceof Error && depth < 5) {
          console.error(`[tRPC] cause[${depth}]:`, cause.message, JSON.stringify(cause, Object.getOwnPropertyNames(cause)));
          cause = cause.cause;
          depth++;
        }
      },
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    if (process.env.NODE_ENV === "production") startMailScheduler();
    console.log(`Server running on http://localhost:${port}/`);
  });
}

startServer().catch(console.error);
