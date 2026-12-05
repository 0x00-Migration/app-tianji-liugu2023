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
  <style id="tj-shell-style">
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
    (function () {
      let mounted = false;

      function loadScriptSequential(spec) {
        return new Promise((resolve) => {
          const s = document.createElement('script');
          if (spec.type) s.type = spec.type;
          if (spec.noModule) s.noModule = true;
          if (spec.crossOrigin) s.crossOrigin = spec.crossOrigin;
          if (spec.src) {
            s.src = spec.src;
            s.async = false;
            s.onload = () => resolve();
            s.onerror = () => resolve();
            document.body.appendChild(s);
          } else {
            const raw = (spec.text || '').trim();
            if (!raw) {
              resolve();
              return;
            }
            s.textContent = raw;
            document.body.appendChild(s);
            resolve();
          }
        });
      }

      async function mountTianjiApp(targetPath) {
        if (mounted) return;
        mounted = true;
        try {
          const reqPath = targetPath || '/';
          const res = await fetch(reqPath, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'text/html,application/xhtml+xml' },
          });
          if (!res.ok && res.status !== 404) {
            throw new Error('Failed to load Tianji UI (HTTP ' + res.status + ')');
          }
          const html = await res.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          if (doc.title) document.title = doc.title;

          const shellStyle = document.getElementById('tj-shell-style');
          if (shellStyle) shellStyle.remove();
          const loadingCard = document.querySelector('main.card');
          if (loadingCard) loadingCard.remove();

          if (doc.documentElement) {
            if (doc.documentElement.className) {
              document.documentElement.className = doc.documentElement.className;
            }
            const rootStyle = doc.documentElement.getAttribute('style');
            if (rootStyle) document.documentElement.setAttribute('style', rootStyle);
          }

          const rootFix = document.createElement('style');
          rootFix.id = 'tj-root-fix';
          rootFix.textContent = [
            'html, body, #root { width: 100%; height: 100%; margin: 0; padding: 0; }',
            'main[aria-label="Tianji Login"] > div, main[aria-label="Tianji Register"] > div { transform: none !important; }',
          ].join('\\n');
          document.head.appendChild(rootFix);

          const scriptSpecs = [];
          const cssPromises = [];
          Array.from(doc.head ? doc.head.children : []).forEach((el) => {
            if (el.tagName === 'SCRIPT') {
              const srcAttr = el.getAttribute('src') || '';
              if (srcAttr.includes('acde-actions-bridge.js')) return;
              scriptSpecs.push({
                src: srcAttr,
                type: el.getAttribute('type') || '',
                noModule: el.hasAttribute('nomodule'),
                crossOrigin: el.getAttribute('crossorigin') || '',
                text: el.textContent || '',
              });
              return;
            }
            if (el.tagName === 'LINK' || el.tagName === 'STYLE' || el.tagName === 'META') {
              if (el.tagName === 'LINK' && (el.getAttribute('rel') || '').toLowerCase() === 'preload') return;
              const clone = document.importNode(el, true);
              if (el.tagName === 'LINK' && (el.getAttribute('rel') || '').toLowerCase() === 'stylesheet') {
                cssPromises.push(
                  new Promise((resolve) => {
                    clone.onload = () => resolve();
                    clone.onerror = () => resolve();
                    setTimeout(resolve, 3000);
                  }),
                );
              }
              document.head.appendChild(clone);
            }
          });
          if (cssPromises.length > 0) {
            await Promise.all(cssPromises);
          }

          const bodyClone = doc.body ? document.importNode(doc.body, true) : null;
          if (bodyClone) {
            Array.from(bodyClone.querySelectorAll('script')).forEach((el) => {
              const srcAttr = el.getAttribute('src') || '';
              if (!srcAttr.includes('acde-actions-bridge.js')) {
                scriptSpecs.push({
                  src: srcAttr,
                  type: el.getAttribute('type') || '',
                  noModule: el.hasAttribute('nomodule'),
                  crossOrigin: el.getAttribute('crossorigin') || '',
                  text: el.textContent || '',
                });
              }
              el.remove();
            });
            document.body.className = bodyClone.className || '';
            document.body.removeAttribute('style');
            document.body.innerHTML = bodyClone.innerHTML;
          }

          for (const spec of scriptSpecs) {
            await loadScriptSequential(spec);
          }
        } catch (err) {
          mounted = false;
          const box = document.getElementById('errbox');
          if (box) {
            box.style.display = 'block';
            box.textContent = String(err && err.message ? err.message : err);
          }
        }
      }

      window.__TIANJI_SOFT_NAVIGATE__ = function (url) {
        try {
          const parsed = new URL(url || '/', window.location.origin);
          if (parsed.origin !== window.location.origin) return;
          const nextPath = parsed.pathname + parsed.search + parsed.hash;
          window.history.pushState(null, '', nextPath);
          window.dispatchEvent(new PopStateEvent('popstate'));
        } catch (_) {}
      };

      async function poll() {
        try {
          const res = await fetch('/__acde/status', { cache: 'no-store' });
          const data = await res.json();
          const phaseEl = document.getElementById('phase');
          if (phaseEl) phaseEl.textContent = data.phase || 'Starting...';
          for (const [k, v] of Object.entries(data.services || {})) {
            const el = document.getElementById('s-' + k);
            if (el) {
              el.textContent = v;
              el.className = 'badge ' + v;
            }
          }
          if (data.error) {
            const box = document.getElementById('errbox');
            if (box) {
              box.style.display = 'block';
              box.textContent = data.error;
            }
          }
          if (data.previousRun && data.previousRun.hadUncleanExit && Array.isArray(data.previousRun.tail) && data.previousRun.tail.length) {
            const prevBox = document.getElementById('prev-crash');
            if (prevBox) {
              prevBox.style.display = 'block';
              const body = document.getElementById('prev-crash-body');
              if (body) body.textContent = data.previousRun.tail.slice(-20).join('\\n');
            }
          }
          if (Array.isArray(data.logs) && data.logs.length) {
            const logsEl = document.getElementById('logs');
            if (logsEl) {
              logsEl.innerHTML = '';
              for (const line of data.logs.slice(-5)) {
                const div = document.createElement('div');
                div.className = 'log-line';
                div.textContent = line;
                logsEl.appendChild(div);
              }
            }
          }
          if (data.ready) {
            // Soft-mount Tianji SPA directly via fetch + DOMParser so Dopame OS (acdes 1.2.3)
            // never triggers a top-level reload/Bad Gateway teardown.
            await mountTianjiApp('/');
            return;
          }
        } catch (e) {}
        setTimeout(poll, 800);
      }
      poll();
    })();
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

export async function proxyHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const rawUrl = req.url || "/";
  const method = (req.method || "GET").toUpperCase();
  const targetPort = state.appTargetPort;
  if (!targetPort) {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Tianji is starting...");
    return;
  }

  try {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (v === undefined || lk.startsWith(":") || HOP_BY_HOP_HEADERS.has(lk)) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(lk, item);
      } else {
        headers.set(lk, v);
      }
    }
    headers.set("host", publicHost);
    headers.set("x-forwarded-host", publicHost);
    headers.set("x-forwarded-proto", "http");
    headers.set("x-real-ip", req.socket.remoteAddress || "127.0.0.1");
    headers.set("accept-encoding", "identity");

    let body: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      if (chunks.length > 0) body = Buffer.concat(chunks);
    }

    const upstream = await fetch(`http://127.0.0.1:${targetPort}${rawUrl}`, {
      method,
      headers,
      body,
      redirect: "manual",
    });

    const respHeaders: Record<string, string | string[]> = {};
    upstream.headers.forEach((value, key) => {
      const lk = key.toLowerCase();
      if (
        HOP_BY_HOP_HEADERS.has(lk) ||
        lk === "set-cookie" ||
        lk === "content-length" ||
        lk === "content-encoding"
      ) {
        return;
      }
      respHeaders[lk] = value;
    });
    const setCookies =
      typeof upstream.headers.getSetCookie === "function"
        ? upstream.headers.getSetCookie()
        : [];
    if (setCookies.length > 0) {
      respHeaders["set-cookie"] = setCookies;
    }
    if (typeof respHeaders.location === "string") {
      respHeaders.location = respHeaders.location.replace(
        new RegExp(`^http://127\\.0\\.0\\.1:${targetPort}(?=/|$)`),
        `http://${publicHost}`,
      );
    }

    const contentType = String(respHeaders["content-type"] || "");
    const rawBuf = Buffer.from(await upstream.arrayBuffer());
    let outBuf = rawBuf;

    if (
      method === "GET" &&
      contentType.includes("text/html") &&
      (upstream.status === 200 || upstream.status === 404)
    ) {
      let html = rawBuf.toString("utf8");
      const actionsTag = '<script type="module" src="/acde-actions-bridge.js"></script>';
      const barTag = '<script src="/__acde/desktop-bar.js" defer></script>';
      html = html.includes("</head>")
        ? html.replace("</head>", `${actionsTag}</head>`)
        : actionsTag + html;
      html = html.includes("</body>")
        ? html.replace("</body>", `${barTag}</body>`)
        : html + barTag;
      outBuf = Buffer.from(html, "utf8");
      delete respHeaders["etag"];
    }

    respHeaders["content-length"] = String(outBuf.length);
    if (upstream.status >= 500 || contentType.includes("text/html")) {
      pushLog(state, "proxy", `${method} ${rawUrl} -> ${upstream.status} (${outBuf.length}B ${contentType.split(";")[0]})`);
    }
    res.writeHead(upstream.status, respHeaders);
    res.end(outBuf);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pushLog(state, "proxy", `HTTP proxy error for ${method} ${rawUrl}: ${msg}`);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Bad Gateway");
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
