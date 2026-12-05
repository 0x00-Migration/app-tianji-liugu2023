import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  attachLogs,
  pushLog,
  runCommand,
  sleep,
  waitForHttpOk,
  waitForUnixSocket,
} from "./process-utils";
import type {
  BundleManifest,
  Ports,
  RuntimePaths,
  Secrets,
  ServiceName,
  StackState,
} from "./types";

export interface ServiceSupervisor {
  children: Map<ServiceName, ChildProcess>;
  isShuttingDown: () => boolean;
}

export async function ensureRuntimeExtracted(
  bundleDir: string,
  dataRoot: string,
  state: StackState,
): Promise<RuntimePaths> {
  const manifestPath = path.join(bundleDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Bundled runtime manifest not found at ${manifestPath}`);
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as BundleManifest;

  const runtimeRoot = path.join(dataRoot, "runtime");
  const runtimeDir = path.join(runtimeRoot, manifest.buildId);
  const readyMarker = path.join(runtimeDir, ".extracted");
  const pgDir = path.join(runtimeDir, "postgres");
  const tianjiDir = path.join(runtimeDir, "tianji");

  if (!fs.existsSync(readyMarker)) {
    state.phase = "extracting bundled PostgreSQL and Tianji runtime";
    pushLog(state, "boot", `Extracting bundled runtime (${manifest.buildId})...`);
    for (const dir of [pgDir, tianjiDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }

    const archivesDir = path.join(bundleDir, "archives");
    await Promise.all([
      runCommand("tar", ["-xzf", path.join(archivesDir, "postgres-linux-x64.tar.gz"), "-C", pgDir]),
      runCommand("tar", ["-xzf", path.join(archivesDir, "tianji-linux-x64.tar.gz"), "-C", tianjiDir]),
    ]);

    fs.writeFileSync(readyMarker, `${new Date().toISOString()}\n`);

    for (const entry of fs.readdirSync(runtimeRoot)) {
      if (entry !== manifest.buildId) {
        fs.rmSync(path.join(runtimeRoot, entry), { recursive: true, force: true });
      }
    }
    pushLog(state, "boot", "Bundled runtime extracted.");
  } else {
    pushLog(state, "boot", `Using extracted runtime (${manifest.buildId}).`);
  }

  return { runtimeDir, pgDir, tianjiDir };
}

/**
 * Built-in controllable local HTTP test endpoint & local Webhook alert sink (127.0.0.1 only).
 * Allows testing HTTP monitors (200 OK / 500 Down / latency) and Webhook alert firing without external services.
 */
export async function startTestEndpoint(
  port: number,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.testEndpoint = "starting";
  const script = `
const http = require("node:http");
const cfg = {
  statusCode: 200,
  delayMs: 5,
  hits: 0,
  lastHitAt: null,
  customMessage: "Tianji built-in HTTP test endpoint is healthy",
};
const webhooks = [];
const MAX_WEBHOOKS = 50;

const snapshot = () => ({
  url: "http://127.0.0.1:${port}/health",
  webhookUrl: "http://127.0.0.1:${port}/webhook",
  statusCode: cfg.statusCode,
  delayMs: cfg.delayMs,
  hits: cfg.hits,
  lastHitAt: cfg.lastHitAt,
  customMessage: cfg.customMessage,
  webhookCount: webhooks.length,
});

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (d) => { if (body.length < 262144) body += d; });
    req.on("end", () => resolve(body));
  });
}

http.createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?")[0];

  if (pathname === "/__control" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(snapshot()));
    return;
  }

  if (pathname === "/__control" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const patch = JSON.parse(body || "{}");
      if (typeof patch.statusCode === "number" && patch.statusCode >= 100 && patch.statusCode <= 599) {
        cfg.statusCode = Math.floor(patch.statusCode);
      }
      if (typeof patch.delayMs === "number" && patch.delayMs >= 0 && patch.delayMs <= 15000) {
        cfg.delayMs = Math.floor(patch.delayMs);
      }
      if (typeof patch.customMessage === "string") {
        cfg.customMessage = patch.customMessage.slice(0, 500);
      }
      if (patch.resetHits) {
        cfg.hits = 0;
        cfg.lastHitAt = null;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snapshot()));
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (pathname === "/__webhooks" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ webhookUrl: "http://127.0.0.1:${port}/webhook", items: webhooks }));
    return;
  }

  if (pathname === "/__webhooks" && req.method === "DELETE") {
    webhooks.length = 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, items: [] }));
    return;
  }

  if (pathname === "/webhook" && req.method === "POST") {
    const raw = await readBody(req);
    let parsed = raw;
    try { parsed = JSON.parse(raw); } catch {}
    const record = {
      id: "wh_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      receivedAt: new Date().toISOString(),
      title: parsed && typeof parsed === "object" ? (parsed.title || "Tianji Alert") : "Tianji Alert",
      content: parsed && typeof parsed === "object" ? (parsed.content || parsed.raw || raw) : raw,
      payload: parsed,
    };
    webhooks.unshift(record);
    if (webhooks.length > MAX_WEBHOOKS) webhooks.length = MAX_WEBHOOKS;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: record.id }));
    return;
  }

  cfg.hits++;
  cfg.lastHitAt = new Date().toISOString();
  const reply = () => {
    res.writeHead(cfg.statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: cfg.statusCode >= 200 && cfg.statusCode < 400,
      service: "tianji-builtin-test-endpoint",
      statusCode: cfg.statusCode,
      delayMs: cfg.delayMs,
      message: cfg.customMessage,
      hits: cfg.hits,
      timestamp: cfg.lastHitAt,
    }));
  };
  if (cfg.delayMs > 0) setTimeout(reply, cfg.delayMs);
  else reply();
}).listen(${port}, "127.0.0.1", () => process.stdout.write("READY\\n"));
`;

  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  sup.children.set("testEndpoint", child);
  child.on("exit", () => {
    if (!sup.isShuttingDown()) state.services.testEndpoint = "error";
  });

  await waitForHttpOk(`http://127.0.0.1:${port}/__control`, 10_000, sup.isShuttingDown);
  state.testEndpointPort = port;
  state.services.testEndpoint = "ready";
  pushLog(state, "test-endpoint", `Ready at http://127.0.0.1:${port}/health (webhook sink: /webhook)`);
}

export function buildDatabaseUrl(pgSockDir: string, port: number, pgPassword: string): string {
  const pw = encodeURIComponent(pgPassword);
  const host = encodeURIComponent(pgSockDir);
  return `postgresql://postgres:${pw}@localhost:${port}/tianji?host=${host}&schema=public`;
}

export async function startPostgres(
  pgDir: string,
  tianjiDir: string,
  dataRoot: string,
  pgSockDir: string,
  port: number,
  secrets: Secrets,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.postgres = "starting";
  const pgData = path.join(dataRoot, "data", "postgres");
  fs.mkdirSync(pgSockDir, { recursive: true, mode: 0o700 });

  const pgEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LD_LIBRARY_PATH: `${path.join(pgDir, "lib")}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
    PGPASSWORD: secrets.pgPassword,
    LC_ALL: "C",
  };

  if (!fs.existsSync(path.join(pgData, "PG_VERSION"))) {
    pushLog(state, "postgres", "Initializing PostgreSQL 16 data directory...");
    fs.mkdirSync(pgData, { recursive: true, mode: 0o700 });
    const pwFile = path.join(pgSockDir, "pgpass");
    fs.writeFileSync(pwFile, `${secrets.pgPassword}\n`, { mode: 0o600 });
    try {
      await runCommand(
        path.join(pgDir, "bin", "initdb"),
        [
          "-D", pgData,
          "-U", "postgres",
          "--encoding=UTF8",
          "--locale=C",
          "--auth=scram-sha-256",
          `--pwfile=${pwFile}`,
        ],
        { env: pgEnv },
      );
    } finally {
      fs.rmSync(pwFile, { force: true });
    }
  } else {
    const stalePid = path.join(pgData, "postmaster.pid");
    if (fs.existsSync(stalePid)) {
      try {
        const pid = Number(fs.readFileSync(stalePid, "utf8").split("\n")[0]?.trim());
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            fs.rmSync(stalePid, { force: true });
          }
        }
      } catch {
        // ignore unreadable pid file
      }
    }
  }

  // Pure AF_UNIX mode: zero host TCP ports opened
  const child = spawn(
    path.join(pgDir, "bin", "postgres"),
    [
      "-D", pgData,
      "-h", "",
      "-p", String(port),
      "-k", pgSockDir,
      "-c", "listen_addresses=",
      "-c", "shared_buffers=24MB",
      "-c", "work_mem=2MB",
      "-c", "max_connections=25",
      "-c", "logging_collector=off",
    ],
    { env: pgEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  sup.children.set("postgres", child);
  attachLogs(state, "postgres", child, path.join(logsDir, "postgres.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!sup.isShuttingDown()) state.services.postgres = "error";
  });

  const pgSockFile = path.join(pgSockDir, `.s.PGSQL.${port}`);
  await waitForUnixSocket(pgSockFile, 30_000, sup.isShuttingDown);
  if (exitedEarly !== null) {
    throw new Error(`PostgreSQL exited prematurely with code ${exitedEarly}`);
  }

  // Ensure database "tianji" exists over AF_UNIX using bundled pg driver
  const pgCandidates = [
    path.join(tianjiDir, "src", "server", "node_modules", "pg"),
    path.join(tianjiDir, "node_modules", "pg"),
  ];
  const pgPath = pgCandidates.find((p) => fs.existsSync(p)) || pgCandidates[0]!;
  const pgModule = JSON.stringify(pgPath);
  const ensureDbScript = `
const { Client } = require(${pgModule});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connectWithRetry(database) {
  const deadline = Date.now() + 30000;
  let lastErr;
  while (Date.now() < deadline) {
    const c = new Client({
      host: ${JSON.stringify(pgSockDir)},
      port: ${port},
      user: "postgres",
      password: process.env.PGPASSWORD,
      database,
    });
    try {
      await c.connect();
      return c;
    } catch (err) {
      lastErr = err;
      try { await c.end(); } catch {}
      await sleep(300);
    }
  }
  throw lastErr || new Error("Timed out connecting to PostgreSQL");
}
(async () => {
  const admin = await connectWithRetry("postgres");
  try {
    const r = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'tianji'");
    if (r.rowCount === 0) await admin.query("CREATE DATABASE tianji");
  } finally {
    await admin.end();
  }
})();
`;
  await runCommand(process.execPath, ["-e", ensureDbScript], { env: pgEnv });

  state.ipc.postgresSocketDir = pgSockDir;
  state.services.postgres = "ready";
  pushLog(state, "postgres", `PostgreSQL 16 ready over AF_UNIX (${pgSockFile})`);
}

function buildBundledLibPath(pgDir: string): string {
  const pgLib = path.join(pgDir, "lib");
  return `${pgLib}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`;
}

function findPrismaEngine(tianjiDir: string, filename: string): string | null {
  const directCandidates = [
    path.join(tianjiDir, "node_modules", ".prisma", "client", filename),
    path.join(tianjiDir, "node_modules", "@prisma", "engines", filename),
    path.join(tianjiDir, "src", "server", "node_modules", ".prisma", "client", filename),
    path.join(tianjiDir, "src", "server", "node_modules", "@prisma", "engines", filename),
  ];
  const direct = directCandidates.find((p) => fs.existsSync(p));
  if (direct) return direct;

  // Bun isolated store: node_modules/.bun/@prisma+engines@*/node_modules/@prisma/engines/<filename>
  const bunStore = path.join(tianjiDir, "node_modules", ".bun");
  if (fs.existsSync(bunStore)) {
    for (const entry of fs.readdirSync(bunStore)) {
      if (!entry.includes("prisma")) continue;
      for (const rel of [
        path.join("node_modules", "@prisma", "engines", filename),
        path.join("node_modules", ".prisma", "client", filename),
        path.join("node_modules", "prisma", filename),
      ]) {
        const candidate = path.join(bunStore, entry, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export async function runPrismaMigrations(
  pgDir: string,
  tianjiDir: string,
  databaseUrl: string,
  state: StackState,
): Promise<void> {
  state.services.migrations = "starting";
  pushLog(state, "migrations", "Applying Prisma PostgreSQL migrations...");
  const serverDir = path.join(tianjiDir, "src", "server");
  const prismaCandidates = [
    path.join(serverDir, "node_modules", "prisma", "build", "index.js"),
    path.join(tianjiDir, "node_modules", "prisma", "build", "index.js"),
  ];
  const prismaCli = prismaCandidates.find((p) => fs.existsSync(p)) || prismaCandidates[0]!;
  const schemaEngine = findPrismaEngine(tianjiDir, "schema-engine-debian-openssl-3.0.x");
  const queryEngine = findPrismaEngine(tianjiDir, "libquery_engine-debian-openssl-3.0.x.so.node");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LD_LIBRARY_PATH: buildBundledLibPath(pgDir),
    DATABASE_URL: databaseUrl,
    NODE_ENV: "production",
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING: "1",
    ...(schemaEngine ? { PRISMA_SCHEMA_ENGINE_BINARY: schemaEngine } : {}),
    ...(queryEngine ? { PRISMA_QUERY_ENGINE_LIBRARY: queryEngine } : {}),
  };

  const { stdout } = await runCommand(
    process.execPath,
    [prismaCli, "migrate", "deploy", "--schema", path.join(serverDir, "prisma", "schema.prisma")],
    { cwd: serverDir, env },
  );
  if (stdout.trim()) {
    pushLog(state, "migrations", stdout.trim());
  }
  state.services.migrations = "ready";
  pushLog(state, "migrations", "Database schema is up to date.");
}

export async function startTianjiServer(
  pgDir: string,
  tianjiDir: string,
  ports: Ports,
  databaseUrl: string,
  secrets: Secrets,
  publicHost: string,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.tianji = "starting";
  const serverDir = path.join(tianjiDir, "src", "server");
  const entryJs = path.join(serverDir, "dist", "src", "server", "main.js");
  const publicDir = path.join(serverDir, "public");
  const queryEngine = findPrismaEngine(tianjiDir, "libquery_engine-debian-openssl-3.0.x.so.node");

  const tianjiEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LD_LIBRARY_PATH: buildBundledLibPath(pgDir),
    NODE_ENV: "production",
    PORT: String(ports.tianji),
    DATABASE_URL: databaseUrl,
    JWT_SECRET: secrets.jwtSecret,
    AUTH_SECRET: secrets.authSecret,
    AUTH_USE_SECURE_COOKIES: "false",
    ALLOW_REGISTER: "true",
    ALLOW_OPENAPI: "true",
    ALLOW_PRIVATE_NETWORK_REQUESTS: "1",
    CACHE_MEMORY_ONLY: "1",
    DISABLE_UDP_SERVER: "1",
    DISABLE_ANONYMOUS_TELEMETRY: "1",
    ENABLE_FUNCTION_WORKER: "1",
    PUBLIC_URL: `http://${publicHost}`,
    TIANJI_PUBLIC_DIR: publicDir,
    ...(queryEngine ? { PRISMA_QUERY_ENGINE_LIBRARY: queryEngine } : {}),
  };

  pushLog(state, "tianji", `Starting Tianji server on Bun (127.0.0.1:${ports.tianji})...`);
  const child = spawn(process.execPath, [entryJs], {
    cwd: serverDir,
    env: tianjiEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  sup.children.set("tianji", child);
  attachLogs(state, "tianji", child, path.join(logsDir, "tianji.log"));

  const recentOutput: string[] = [];
  const captureChunk = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      recentOutput.push(trimmed);
      if (recentOutput.length > 25) recentOutput.shift();
    }
  };
  child.stdout?.on("data", captureChunk);
  child.stderr?.on("data", captureChunk);

  let exitedEarly: number | null = null;
  child.on("exit", (code, signal) => {
    exitedEarly = code ?? (signal ? 128 : 1);
    if (!sup.isShuttingDown()) state.services.tianji = "error";
  });

  try {
    await waitForHttpOk(
      `http://127.0.0.1:${ports.tianji}/health?db=1`,
      90_000,
      () => sup.isShuttingDown() || exitedEarly !== null,
    );
  } catch (err) {
    const tail = recentOutput.length > 0 ? `\n--- tianji output ---\n${recentOutput.slice(-18).join("\n")}` : "";
    if (exitedEarly !== null) {
      throw new Error(`Tianji server exited prematurely with code ${exitedEarly}${tail}`);
    }
    throw new Error(`${err instanceof Error ? err.message : String(err)}${tail}`);
  }
  if (exitedEarly !== null) {
    const tail = recentOutput.length > 0 ? `\n--- tianji output ---\n${recentOutput.slice(-18).join("\n")}` : "";
    throw new Error(`Tianji server exited prematurely with code ${exitedEarly}${tail}`);
  }

  state.appTargetPort = ports.tianji;
  state.services.tianji = "ready";
  pushLog(state, "tianji", `Tianji server ready on 127.0.0.1:${ports.tianji}`);
}

export async function stopAllChildren(
  children: Map<ServiceName, ChildProcess>,
): Promise<void> {
  // Stop application & test endpoint first so active DB connections close cleanly before PostgreSQL stops
  const order: ServiceName[] = ["tianji", "testEndpoint", "postgres"];
  for (const name of order) {
    const child = children.get(name);
    if (!child || child.exitCode !== null || child.killed) continue;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    const deadline = Date.now() + (name === "postgres" ? 1500 : 800);
    while (child.exitCode === null && Date.now() < deadline) {
      await sleep(50);
    }
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  children.clear();
}
