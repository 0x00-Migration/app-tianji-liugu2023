import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Ports, Secrets, StackState } from "./types";

const MAX_LOG_LINES = 300;
let logSink: ((tag: string, line: string) => void) | null = null;

export function setLogSink(sink: ((tag: string, line: string) => void) | null): void {
  logSink = sink;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pushLog(state: StackState, tag: string, raw: string): void {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  for (const line of lines) {
    const entry = `[${new Date().toISOString().slice(11, 19)}] [${tag}] ${line}`;
    state.logs.push(entry);
    if (state.logs.length > MAX_LOG_LINES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
    }
    if (logSink) {
      logSink(tag, line);
    } else {
      console.log(entry);
    }
  }
}

export function attachLogs(
  state: StackState,
  tag: string,
  child: ChildProcess,
  logFile: string,
): void {
  let stream: fs.WriteStream | null = null;
  try {
    stream = fs.createWriteStream(logFile, { flags: "a" });
  } catch {
    stream = null;
  }

  const handleChunk = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (stream) stream.write(text);
    pushLog(state, tag, text);
  };

  child.stdout?.on("data", handleChunk);
  child.stderr?.on("data", handleChunk);
  child.on("close", () => {
    stream?.end();
  });
}

export function runCommand(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `Command failed (${code}): ${cmd} ${args.join(" ")}\n${stderr || stdout}`.trim(),
          ),
        );
      }
    });
  });
}

export function loadOrCreateSecrets(dataRoot: string): Secrets {
  const configDir = path.join(dataRoot, "config");
  const secretsPath = path.join(configDir, "secrets.json");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, "utf8")) as Partial<Secrets>;
      if (parsed.pgPassword && parsed.jwtSecret && parsed.authSecret) {
        return parsed as Secrets;
      }
    } catch {
      // Regenerate corrupted secrets file
    }
  }

  const secrets: Secrets = {
    pgPassword: crypto.randomBytes(20).toString("hex"),
    jwtSecret: crypto.randomBytes(32).toString("hex"),
    authSecret: crypto.randomBytes(32).toString("hex"),
  };
  fs.writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + "\n", {
    mode: 0o600,
  });
  return secrets;
}

/**
 * Resolve a short AF_UNIX socket directory path (< 50 bytes) so PostgreSQL
 * never hits Linux's 108-byte sun_path limit regardless of XDG_DATA_HOME length.
 */
export function resolveIpcSocketDir(dataRoot: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(path.resolve(dataRoot))
    .digest("hex")
    .slice(0, 12);
  const baseTmp = process.env.XDG_RUNTIME_DIR || os.tmpdir() || "/tmp";
  const dir = path.join(baseTmp, `tj-${hash}`);
  if (dir.length > 72) {
    return path.join("/tmp", `tj-${hash}`);
  }
  return dir;
}

/**
 * Allocate 3 free loopback ports inside a clean Bun subprocess (without acde-listen.js preload)
 * so child services (PostgreSQL socket port number, Tianji HTTP, Test Endpoint) never collide.
 */
export async function allocateFreePorts(): Promise<Ports> {
  const script = `
const net = require("node:net");
function getPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}
Promise.all([getPort(), getPort(), getPort()]).then(([pg, tianji, testEndpoint]) => {
  process.stdout.write(JSON.stringify({ pg, tianji, testEndpoint }));
});
`;
  const { stdout } = await runCommand(process.execPath, ["-e", script], {
    env: { ...process.env },
  });
  return JSON.parse(stdout.trim()) as Ports;
}

export async function waitForUnixSocket(
  sockPath: string,
  timeoutMs: number,
  isShuttingDown: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isShuttingDown()) {
      throw new Error("Shutting down while waiting for Unix socket");
    }
    if (fs.existsSync(sockPath)) {
      const ok = await new Promise<boolean>((resolve) => {
        const s = net.createConnection({ path: sockPath });
        s.once("connect", () => {
          s.destroy();
          resolve(true);
        });
        s.once("error", () => {
          s.destroy();
          resolve(false);
        });
      });
      if (ok) return;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for Unix socket: ${sockPath}`);
}

export async function waitForHttpOk(
  url: string,
  timeoutMs: number,
  isShuttingDown: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isShuttingDown()) {
      throw new Error("Shutting down while waiting for HTTP readiness");
    }
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, { timeout: 2000 }, (res) => {
        res.resume();
        resolve((res.statusCode || 500) >= 200 && (res.statusCode || 500) < 400);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await sleep(300);
  }
  throw new Error(`Timed out waiting for HTTP service: ${url}`);
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

export function readJsonBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${(err as Error).message}`));
      }
    });
  });
}
