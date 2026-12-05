import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleActionAddWebsiteAndVisit,
  handleActionCreateHttpMonitor,
  handleActionCreateStatusPage,
  handleActionRegisterOrLogin,
  handleActionRunCustomScript,
  handleDiagnostics,
  handleExportReport,
  handleListWebsites,
  handleQuickProbe,
  handleTestEndpointProxy,
  handleWebhooksProxy,
} from "./adapter/api-handlers";
import { DebugLogger } from "./adapter/debug-logger";
import { DESKTOP_BAR_JS } from "./adapter/desktop-bar";
import {
  allocateFreePorts,
  loadOrCreateSecrets,
  pushLog,
  resolveIpcSocketDir,
  sendJson,
  setLogSink,
} from "./adapter/process-utils";
import { proxyHttpRequest, proxyUpgrade, renderLoadingHtml } from "./adapter/proxy";
import {
  buildDatabaseUrl,
  ensureRuntimeExtracted,
  runPrismaMigrations,
  startPostgres,
  startTestEndpoint,
  startTianjiServer,
  stopAllChildren,
} from "./adapter/services";
import type { ServiceName, StackState } from "./adapter/types";
import { renderWebsiteTestPageHtml } from "./adapter/website-test-page";

// Dopame OS bwrap sets HTTP_PROXY/NODE_USE_ENV_PROXY=1 for outbound internet access.
// The local ACDE gateway (server.ts) only proxies to 127.0.0.1 (with Host: acde.local),
// so clear proxy vars in the gateway process to prevent Bun/Node from routing loopback
// requests to 127.0.0.1:3128 and getting 502 Bad Gateway.
for (const key of [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NODE_USE_ENV_PROXY",
]) {
  delete process.env[key];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ID = process.env.ACDE_APP_ID || "tianji";
const DOPAME_STORAGE_DIR = path.join(
  os.homedir(),
  ".local",
  "share",
  "acde",
  "storage",
  `app-${APP_ID}`,
);
// On Dopame OS 1.2.3, /home/ac is a tmpfs RAMdisk; real persistent disk storage is bind-mounted
// at ~/.local/share/acde/storage/app-<id> and cache at $XDG_CACHE_HOME (~/.cache/acde/apps/<id>).
// Writing runtime/data to tmpfs would waste ~450MB of cgroup RAM and lose data on restart!
const DATA_ROOT = (() => {
  const envData = process.env.ACDE_APP_DATA;
  if (fs.existsSync(DOPAME_STORAGE_DIR) && (!envData || envData.startsWith(os.homedir()))) {
    return DOPAME_STORAGE_DIR;
  }
  return path.resolve(envData || process.cwd());
})();
const RUNTIME_CACHE_ROOT = (() => {
  const xdgCache = process.env.XDG_CACHE_HOME;
  if (xdgCache && (!process.env.ACDE_APP_DATA || process.env.ACDE_APP_DATA.startsWith(os.homedir()))) {
    return path.resolve(xdgCache);
  }
  return DATA_ROOT;
})();
const BUNDLE_DIR = path.resolve(
  [
    path.resolve(__dirname, "runtime-bundle/_tianji_bundle"),
    path.resolve(__dirname, "../web/_tianji_bundle"),
  ].find((p) => fs.existsSync(path.join(p, "manifest.json"))) ||
    path.resolve(__dirname, "runtime-bundle/_tianji_bundle"),
);
const LISTEN_PORT = Number(process.env.PORT || 3000);
const PUBLIC_HOST = process.env.TIANJI_PUBLIC_HOST || "acde.local";

const state: StackState = {
  phase: "initializing",
  ready: false,
  error: null,
  startedAt: new Date().toISOString(),
  services: {
    postgres: "pending",
    migrations: "pending",
    tianji: "pending",
    testEndpoint: "pending",
  },
  ports: null,
  ipc: {
    postgresSocketDir: null,
  },
  logs: [],
  appTargetPort: null,
  testEndpointPort: null,
  runtimeTianjiDir: null,
};

const children = new Map<ServiceName, ChildProcess>();
const debugLog = new DebugLogger(DATA_ROOT);
setLogSink((tag, line) => debugLog.write(tag, line));
debugLog.startMemoryMonitor(children, () => state.phase);

process.on("uncaughtException", (err) => {
  debugLog.write("fatal", `uncaughtException: ${err.stack || err.message}`);
});
process.on("unhandledRejection", (reason) => {
  debugLog.write("fatal", `unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});

let shuttingDown = false;
const supervisor = {
  children,
  isShuttingDown: () => shuttingDown,
};

async function bootStack(): Promise<void> {
  try {
    const logsDir = path.join(DATA_ROOT, "logs");
    fs.mkdirSync(logsDir, { recursive: true });

    const secrets = loadOrCreateSecrets(DATA_ROOT);
    const ipcSockDir = resolveIpcSocketDir(DATA_ROOT);
    const runtime = await ensureRuntimeExtracted(BUNDLE_DIR, RUNTIME_CACHE_ROOT, state);
    state.runtimeTianjiDir = runtime.tianjiDir;

    state.phase = "allocating internal ports";
    const ports = await allocateFreePorts();
    state.ports = ports;
    pushLog(state, "boot", `IPC socket dir: ${ipcSockDir} | ports: ${JSON.stringify(ports)}`);

    state.phase = "starting PostgreSQL 16 (AF_UNIX) and built-in HTTP test endpoint";
    await Promise.all([
      startPostgres(
        runtime.pgDir,
        runtime.tianjiDir,
        DATA_ROOT,
        ipcSockDir,
        ports.pg,
        secrets,
        logsDir,
        state,
        supervisor,
      ),
      startTestEndpoint(ports.testEndpoint, state, supervisor),
    ]);

    const databaseUrl = buildDatabaseUrl(ipcSockDir, ports.pg, secrets.pgPassword);

    state.phase = "running Prisma database migrations";
    await runPrismaMigrations(runtime.pgDir, runtime.tianjiDir, databaseUrl, state);

    state.phase = "starting Tianji server on Bun runtime";
    await startTianjiServer(
      runtime.pgDir,
      runtime.tianjiDir,
      ports,
      databaseUrl,
      secrets,
      PUBLIC_HOST,
      logsDir,
      state,
      supervisor,
    );

    state.phase = "ready";
    state.ready = true;
    pushLog(state, "boot", "All Tianji services are up and ready!");
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    state.phase = "failed";
    state.error = msg;
    pushLog(state, "boot", `Startup failed: ${msg}`);
  }
}

async function shutdownAll(reason = "signal"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  pushLog(state, "boot", "Shutting down Tianji and bundled PostgreSQL...");
  await stopAllChildren(children);
  debugLog.markCleanShutdown(reason);
}

function sendJsAsset(res: http.ServerResponse, code: string): void {
  const buf = Buffer.from(code, "utf8");
  res.writeHead(200, {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(buf.length),
  });
  res.end(buf);
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  const pathname = url.split("?")[0] || "/";
  if (pathname !== "/__acde/status") {
    debugLog.write("req", `${req.method} ${url} ready=${state.ready}`);
  }

  if (pathname === "/__acde/desktop-bar.js") {
    sendJsAsset(res, DESKTOP_BAR_JS);
    return;
  }
  if (pathname === "/acde-actions-bridge.js") {
    const bridgePath = [
      path.resolve(__dirname, "../web/acde-actions-bridge.js"),
      path.resolve(__dirname, "public/acde-actions-bridge.js"),
    ].find((p) => fs.existsSync(p));
    if (bridgePath) {
      sendJsAsset(res, fs.readFileSync(bridgePath, "utf8"));
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("actions bridge not found");
    }
    return;
  }
  if (pathname === "/__acde/status") {
    sendJson(res, 200, {
      phase: state.phase,
      ready: state.ready,
      error: state.error,
      services: state.services,
      logs: state.logs.slice(-40),
      previousRun: debugLog.getPreviousRunInfo(),
    });
    return;
  }
  if (pathname === "/__acde/debug-log") {
    const u = new URL(url, `http://${PUBLIC_HOST}`);
    if (u.searchParams.get("format") === "text") {
      const prev = debugLog.getPreviousRunInfo();
      const text = [
        "=== CURRENT RUN ===",
        ...debugLog.getCurrentLogTail(150),
        "",
        `=== PREVIOUS RUN (uncleanExit=${prev.hadUncleanExit}) ===`,
        ...prev.tail,
      ].join("\n");
      const buf = Buffer.from(text, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }
    sendJson(res, 200, {
      current: debugLog.getCurrentLogTail(150),
      previousRun: debugLog.getPreviousRunInfo(),
    });
    return;
  }
  if (pathname === "/__acde/diagnostics") {
    handleDiagnostics(res, state, DATA_ROOT);
    return;
  }
  if (pathname === "/__acde/test-endpoint") {
    handleTestEndpointProxy(req, res, state);
    return;
  }
  if (pathname === "/__acde/webhooks") {
    handleWebhooksProxy(req, res, state);
    return;
  }
  if (pathname === "/__acde/quick-probe" && req.method === "POST") {
    void handleQuickProbe(req, res, state);
    return;
  }
  if (pathname === "/__acde/websites" && req.method === "GET") {
    void handleListWebsites(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/website-test" && req.method === "GET") {
    const u = new URL(url, `http://${PUBLIC_HOST}`);
    const websiteId = u.searchParams.get("websiteId") || "";
    const html = Buffer.from(renderWebsiteTestPageHtml(websiteId), "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": String(html.length),
    });
    res.end(html);
    return;
  }
  if (pathname === "/__acde/export-report" && req.method === "GET") {
    void handleExportReport(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/actions/register-or-login" && req.method === "POST") {
    void handleActionRegisterOrLogin(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/actions/add-website-and-visit" && req.method === "POST") {
    void handleActionAddWebsiteAndVisit(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/actions/create-http-monitor" && req.method === "POST") {
    void handleActionCreateHttpMonitor(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/actions/create-status-page" && req.method === "POST") {
    void handleActionCreateStatusPage(req, res, state, PUBLIC_HOST);
    return;
  }
  if (pathname === "/__acde/actions/run-custom-script" && req.method === "POST") {
    void handleActionRunCustomScript(req, res, state, PUBLIC_HOST);
    return;
  }

  if (!state.ready) {
    if (req.headers.accept?.includes("application/json")) {
      sendJson(res, 503, { ready: false, phase: state.phase, error: state.error });
    } else {
      const html = Buffer.from(renderLoadingHtml(), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(html.length),
      });
      res.end(html);
    }
    return;
  }

  void proxyHttpRequest(req, res, state, PUBLIC_HOST);
});

server.on("upgrade", (req, socket, head) => {
  proxyUpgrade(req, socket as net.Socket, head, state, PUBLIC_HOST);
});

server.listen(LISTEN_PORT, () => {
  pushLog(state, "boot", `Tianji ACDE gateway listening on port ${LISTEN_PORT}`);
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => {
    void shutdownAll(sig).finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    });
  });
}

void bootStack();
