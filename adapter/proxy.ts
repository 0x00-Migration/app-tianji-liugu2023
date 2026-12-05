import http from "node:http";
import net from "node:net";
import { pushLog } from "./process-utils";
import type { StackState } from "./types";

export function renderLoadingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Starting Tianji...</title>
  <script type="module" src="/acde-actions-bridge.js"></script>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0f172a; color: #e2e8f0; padding: 24px;
    }
    .card {
      width: 100%; max-width: 560px; background: #1e293b; border: 1px solid #334155;
      border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.35);
    }
    .header { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
    h1 { margin: 0; font-size: 22px; font-weight: 600; color: #f8fafc; }
    .sub { margin: 0 0 20px; font-size: 14px; color: #94a3b8; }
    .list { list-style: none; padding: 0; margin: 0 0 18px; display: grid; gap: 10px; }
    .item {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 14px; border-radius: 8px; background: #0f172a; border: 1px solid #334155;
      font-size: 14px;
    }
    .badge {
      font-size: 12px; font-weight: 600; padding: 2px 10px; border-radius: 999px;
      text-transform: uppercase; letter-spacing: 0.04em;
    }
    .pending { background: #334155; color: #cbd5e1; }
    .starting { background: #1d4ed8; color: #dbeafe; }
    .ready { background: #15803d; color: #dcfce7; }
    .error { background: #b91c1c; color: #fee2e2; }
    .errbox {
      display: none; margin-top: 12px; padding: 12px; border-radius: 8px;
      background: #450a0a; border: 1px solid #dc2626; color: #fecaca;
      font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap;
      max-height: 180px; overflow: auto;
    }
    .logs {
      margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: #020617;
      border: 1px solid #1e293b; color: #94a3b8; font-family: ui-monospace, monospace;
      font-size: 11px; line-height: 1.55; overflow: hidden;
    }
    .log-line {
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .prev-crash {
      display: none; margin-top: 12px; padding: 10px 12px; border-radius: 8px;
      background: #271705; border: 1px solid #b45309; color: #fde68a; font-size: 12px;
    }
    .prev-crash summary { cursor: pointer; font-weight: 600; }
    .prev-crash pre {
      margin: 8px 0 0; font-family: ui-monospace, monospace; font-size: 10.5px;
      line-height: 1.4; white-space: pre-wrap; word-break: break-all;
      max-height: 180px; overflow: auto; color: #fef3c7;
    }
  </style>
</head>
<body>
  <main class="card" role="main" aria-live="polite" aria-label="Tianji startup status">
    <div class="header">
      <h1>Tianji</h1>
    </div>
    <p class="sub" id="phase">Starting local PostgreSQL and Tianji backend...</p>
    <ul class="list" aria-label="Bundled services startup status">
      <li class="item"><span>PostgreSQL 16 (AF_UNIX)</span><span class="badge pending" id="s-postgres">pending</span></li>
      <li class="item"><span>Prisma Database Migrations</span><span class="badge pending" id="s-migrations">pending</span></li>
      <li class="item"><span>Built-in HTTP Test Endpoint &amp; Webhook Sink</span><span class="badge pending" id="s-testEndpoint">pending</span></li>
      <li class="item"><span>Tianji Server (Bun Runtime + VM Sandbox)</span><span class="badge pending" id="s-tianji">pending</span></li>
    </ul>
    <div class="errbox" id="errbox" role="alert"></div>
    <details class="prev-crash" id="prev-crash">
      <summary>Previous run exited unexpectedly (click to inspect debug/memory log)</summary>
      <pre id="prev-crash-body"></pre>
    </details>
    <div class="logs" id="logs"><div class="log-line">Waiting for services...</div></div>
  </main>
  <script>
    async function poll() {
      try {
        const res = await fetch('/__acde/status', { cache: 'no-store' });
        const data = await res.json();
        document.getElementById('phase').textContent = data.phase || 'Starting...';
        for (const [k, v] of Object.entries(data.services || {})) {
          const el = document.getElementById('s-' + k);
          if (el) {
            el.textContent = v;
            el.className = 'badge ' + v;
          }
        }
        if (data.error) {
          const box = document.getElementById('errbox');
          box.style.display = 'block';
          box.textContent = data.error;
        }
        if (data.previousRun && data.previousRun.hadUncleanExit && Array.isArray(data.previousRun.tail) && data.previousRun.tail.length) {
          const prevBox = document.getElementById('prev-crash');
          prevBox.style.display = 'block';
          document.getElementById('prev-crash-body').textContent = data.previousRun.tail.slice(-20).join('\\n');
        }
        if (Array.isArray(data.logs) && data.logs.length) {
          const logsEl = document.getElementById('logs');
          logsEl.innerHTML = '';
          for (const line of data.logs.slice(-5)) {
            const div = document.createElement('div');
            div.className = 'log-line';
            div.textContent = line;
            logsEl.appendChild(div);
          }
        }
        if (data.ready) {
          window.location.reload();
          return;
        }
      } catch (e) {}
      setTimeout(poll, 800);
    }
    poll();
  </script>
</body>
</html>`;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function proxyHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): void {
  const rawUrl = req.url || "/";
  const method = (req.method || "GET").toUpperCase();
  const targetPort = state.appTargetPort;
  if (!targetPort) {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Tianji is starting...");
    return;
  }

  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (v === undefined || lk.startsWith(":") || HOP_BY_HOP_HEADERS.has(lk)) continue;
    headers[lk] = v;
  }
  headers.host = publicHost;
  headers["x-forwarded-host"] = publicHost;
  headers["x-forwarded-proto"] = "http";
  headers["x-real-ip"] = req.socket.remoteAddress || "127.0.0.1";

  const wantsHtml =
    method === "GET" &&
    typeof req.headers.accept === "string" &&
    req.headers.accept.includes("text/html");
  if (wantsHtml) {
    headers["accept-encoding"] = "identity";
    pushLog(state, "proxy", `-> ${method} ${rawUrl} (HTML)`);
  }

  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: targetPort,
      path: rawUrl,
      method,
      headers,
      timeout: 30_000,
    },
    (proxyRes) => {
      const respHeaders: http.IncomingHttpHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (v === undefined || HOP_BY_HOP_HEADERS.has(lk)) continue;
        respHeaders[lk] = v;
      }
      if (typeof respHeaders.location === "string") {
        respHeaders.location = respHeaders.location.replace(
          new RegExp(`^http://127\\.0\\.0\\.1:${targetPort}(?=/|$)`),
          `http://${publicHost}`,
        );
      }

      const contentType = String(respHeaders["content-type"] || "");
      const contentEncoding = String(respHeaders["content-encoding"] || "");
      const isHtmlPage =
        method === "GET" &&
        contentType.includes("text/html") &&
        !contentEncoding &&
        (proxyRes.statusCode === 200 || proxyRes.statusCode === 404);

      if (isHtmlPage) {
        const chunks: Buffer[] = [];
        proxyRes.on("data", (c: Buffer) => chunks.push(c));
        proxyRes.on("error", (err) => {
          pushLog(state, "proxy", `HTML response error for ${rawUrl}: ${err.message}`);
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain" });
          }
          res.end("Bad Gateway");
        });
        proxyRes.on("end", () => {
          let html = Buffer.concat(chunks).toString("utf8");
          const actionsTag = '<script type="module" src="/acde-actions-bridge.js"></script>';
          const barTag = '<script src="/__acde/desktop-bar.js" defer></script>';
          if (html.includes("</head>")) {
            html = html.replace("</head>", `${actionsTag}</head>`);
          } else {
            html = actionsTag + html;
          }
          html = html.includes("</body>")
            ? html.replace("</body>", `${barTag}</body>`)
            : html + barTag;
          const outBuf = Buffer.from(html, "utf8");
          delete respHeaders["content-length"];
          delete respHeaders["etag"];
          respHeaders["content-length"] = String(outBuf.length);
          pushLog(state, "proxy", `<- ${proxyRes.statusCode || 200} ${rawUrl} (${outBuf.length} bytes HTML)`);
          res.writeHead(proxyRes.statusCode || 200, respHeaders);
          res.end(outBuf);
        });
        return;
      }

      if ((proxyRes.statusCode || 502) >= 500) {
        pushLog(state, "proxy", `Upstream ${proxyRes.statusCode} for ${method} ${rawUrl}`);
      }
      res.writeHead(proxyRes.statusCode || 502, respHeaders);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("timeout", () => {
    pushLog(state, "proxy", `HTTP proxy timeout for ${method} ${rawUrl}`);
    proxyReq.destroy(new Error("Upstream request timed out"));
  });

  proxyReq.on("error", (err) => {
    pushLog(state, "proxy", `HTTP proxy error for ${rawUrl}: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Bad Gateway");
  });

  if (method === "GET" || method === "HEAD") {
    proxyReq.end();
  } else {
    req.on("aborted", () => proxyReq.destroy());
    req.pipe(proxyReq);
  }
}

export function proxyUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  state: StackState,
  publicHost: string,
): void {
  const targetPort = state.appTargetPort;
  if (!targetPort) {
    socket.destroy();
    return;
  }

  const targetPath = req.url || "/";
  const upstream = net.connect(targetPort, "127.0.0.1", () => {
    const rawHeaders: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]!;
      const v = req.rawHeaders[i + 1]!;
      rawHeaders.push(k.toLowerCase() === "host" ? `Host: ${publicHost}` : `${k}: ${v}`);
    }
    rawHeaders.push(`X-Forwarded-Host: ${publicHost}`);
    rawHeaders.push("X-Forwarded-Proto: http");
    const handshake =
      `${req.method || "GET"} ${targetPath} HTTP/${req.httpVersion}\r\n` +
      `${rawHeaders.join("\r\n")}\r\n\r\n`;
    upstream.write(handshake);
    if (head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}
