import http from "node:http";
import https from "node:https";
import { readJsonBody, sendJson, sleep } from "./process-utils";
import type { StackState } from "./types";

interface InternalResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

function internalRequest(
  port: number,
  reqPath: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    publicHost?: string;
  } = {},
): Promise<InternalResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : undefined;
    const headers: Record<string, string> = {
      host: opts.publicHost || "acde.local",
      "x-forwarded-host": opts.publicHost || "acde.local",
      "x-forwarded-proto": "http",
      ...(opts.headers || {}),
    };
    if (bodyBuf) {
      headers["content-length"] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: opts.method || "GET",
        headers,
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode || 500,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Internal request timed out: ${reqPath}`));
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function extractSetCookies(headers: http.IncomingHttpHeaders): string[] {
  const sc = headers["set-cookie"];
  if (!sc) return [];
  return Array.isArray(sc) ? sc : [sc];
}

function mergeCookieHeader(existing: string | undefined, setCookies: string[]): string {
  const jar = new Map<string, string>();
  if (existing) {
    for (const part of existing.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  for (const sc of setCookies) {
    const first = sc.split(";")[0] || "";
    const idx = first.indexOf("=");
    if (idx > 0) jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function trpcQuery(
  port: number,
  procedure: string,
  input: unknown,
  cookie: string,
  publicHost: string,
): Promise<any> {
  const qs =
    input === undefined
      ? ""
      : `?input=${encodeURIComponent(JSON.stringify(input))}`;
  const res = await internalRequest(port, `/trpc/${procedure}${qs}`, {
    method: "GET",
    headers: { cookie, accept: "application/json" },
    publicHost,
  });
  if (res.status >= 400) {
    throw new Error(
      res.json?.error?.message || `tRPC ${procedure} failed (${res.status}): ${res.text.slice(0, 200)}`,
    );
  }
  return res.json?.result?.data;
}

async function trpcMutate(
  port: number,
  procedure: string,
  input: unknown,
  cookie: string,
  publicHost: string,
): Promise<any> {
  const res = await internalRequest(port, `/trpc/${procedure}`, {
    method: "POST",
    headers: {
      cookie,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(input ?? {}),
    publicHost,
  });
  if (res.status >= 400) {
    throw new Error(
      res.json?.error?.message || `tRPC ${procedure} failed (${res.status}): ${res.text.slice(0, 200)}`,
    );
  }
  return res.json?.result?.data;
}

async function resolveCurrentUserAndWorkspace(
  port: number,
  cookie: string,
  publicHost: string,
  requestedWorkspaceId?: string,
): Promise<{ user: any; workspaceId: string }> {
  const user = await trpcQuery(port, "user.info", undefined, cookie, publicHost);
  if (!user || !user.id) {
    throw new Error("Not signed in. Please register or log in first.");
  }
  const workspaceId =
    requestedWorkspaceId ||
    user.currentWorkspaceId ||
    user.workspaces?.[0]?.workspace?.id;
  if (!workspaceId) {
    throw new Error("No active workspace found for current user.");
  }
  return { user, workspaceId };
}

export function handleDiagnostics(
  res: http.ServerResponse,
  state: StackState,
  dataRoot: string,
): void {
  sendJson(res, 200, {
    app: "tianji",
    ready: state.ready,
    phase: state.phase,
    error: state.error,
    startedAt: state.startedAt,
    uptimeSeconds: Math.round(process.uptime()),
    runtime: {
      engine: "Bun",
      version: typeof (globalThis as any).Bun !== "undefined" ? (globalThis as any).Bun.version : process.version,
      platform: process.platform,
      arch: process.arch,
    },
    dataRoot,
    ipc: state.ipc,
    services: state.services,
    endpoints: {
      testEndpointUrl: state.testEndpointPort
        ? `http://127.0.0.1:${state.testEndpointPort}/health`
        : null,
      webhookSinkUrl: state.testEndpointPort
        ? `http://127.0.0.1:${state.testEndpointPort}/webhook`
        : null,
      websiteTestPageUrl: "/__acde/website-test",
    },
    logs: state.logs.slice(-60),
  });
}

export function handleTestEndpointProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
): void {
  const port = state.testEndpointPort;
  if (!port) {
    sendJson(res, 503, { error: "Built-in test endpoint not ready yet" });
    return;
  }
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port,
      path: "/__control",
      method: req.method || "GET",
      headers: { "content-type": "application/json" },
    },
    (proxyRes) => {
      const chunks: Buffer[] = [];
      proxyRes.on("data", (c: Buffer) => chunks.push(c));
      proxyRes.on("end", () => {
        res.writeHead(proxyRes.statusCode || 200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(Buffer.concat(chunks));
      });
    },
  );
  proxyReq.on("error", (err) => sendJson(res, 502, { error: err.message }));
  req.pipe(proxyReq);
}

export function handleWebhooksProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
): void {
  const port = state.testEndpointPort;
  if (!port) {
    sendJson(res, 503, { error: "Built-in webhook sink not ready yet" });
    return;
  }
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port,
      path: "/__webhooks",
      method: req.method || "GET",
    },
    (proxyRes) => {
      const chunks: Buffer[] = [];
      proxyRes.on("data", (c: Buffer) => chunks.push(c));
      proxyRes.on("end", () => {
        res.writeHead(proxyRes.statusCode || 200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(Buffer.concat(chunks));
      });
    },
  );
  proxyReq.on("error", (err) => sendJson(res, 502, { error: err.message }));
  proxyReq.end();
}

export async function handleQuickProbe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
): Promise<void> {
  try {
    const body = await readJsonBody(req);
    const defaultUrl = state.testEndpointPort
      ? `http://127.0.0.1:${state.testEndpointPort}/health`
      : "";
    const targetUrl =
      typeof body?.url === "string" && body.url.trim() ? body.url.trim() : defaultUrl;
    const method =
      typeof body?.method === "string" && ["GET", "HEAD", "POST"].includes(body.method.toUpperCase())
        ? body.method.toUpperCase()
        : "GET";

    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      sendJson(res, 400, { error: "Valid http/https url is required" });
      return;
    }

    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === "https:" ? https : http;
    const t0 = performance.now();

    const probeResult = await new Promise<{
      statusCode: number;
      statusText: string;
      headers: Record<string, string>;
      bodyPreview: string;
      durationMs: number;
    }>((resolve, reject) => {
      const pReq = mod.request(
        parsed,
        { method, timeout: 10_000 },
        (pRes) => {
          const chunks: Buffer[] = [];
          let total = 0;
          pRes.on("data", (c: Buffer) => {
            if (total < 4096) {
              chunks.push(c);
              total += c.length;
            }
          });
          pRes.on("end", () => {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(pRes.headers)) {
              if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : String(v);
            }
            resolve({
              statusCode: pRes.statusCode || 0,
              statusText: pRes.statusMessage || "",
              headers,
              bodyPreview: Buffer.concat(chunks).toString("utf8").slice(0, 1000),
              durationMs: Math.max(1, Math.round(performance.now() - t0)),
            });
          });
        },
      );
      pReq.on("error", reject);
      pReq.on("timeout", () => {
        pReq.destroy();
        reject(new Error("Probe timed out after 10s"));
      });
      pReq.end();
    });

    sendJson(res, 200, { url: targetUrl, method, ...probeResult });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleListWebsites(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is starting" });
    return;
  }
  try {
    const cookie = req.headers.cookie || "";
    const { workspaceId } = await resolveCurrentUserAndWorkspace(port, cookie, publicHost);
    const websites = await trpcQuery(port, "website.all", { workspaceId }, cookie, publicHost);
    sendJson(res, 200, { workspaceId, websites: Array.isArray(websites) ? websites : [] });
  } catch (err) {
    sendJson(res, 401, {
      error: err instanceof Error ? err.message : String(err),
      websites: [],
    });
  }
}

export async function handleActionRegisterOrLogin(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const mode = typeof body?.mode === "string" ? body.mode.toLowerCase() : "auto";
    if (!username || !password) {
      sendJson(res, 400, { error: "username and password are required" });
      return;
    }

    let actionTaken = "login";
    if (mode === "register" || mode === "auto") {
      try {
        await trpcMutate(port, "user.register", { username, password }, "", publicHost);
        actionTaken = "register";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mode === "register" && !/exist/i.test(msg)) {
          throw err;
        }
        if (mode === "register" && /exist/i.test(msg)) {
          throw new Error(`User "${username}" already exists`);
        }
      }
    }

    // Perform real Auth.js CSRF + credentials callback login so session cookie is identical to UI login
    const csrfRes = await internalRequest(port, "/api/auth/csrf", {
      method: "GET",
      publicHost,
    });
    const csrfToken = csrfRes.json?.csrfToken;
    if (!csrfToken) {
      throw new Error("Failed to obtain Auth.js CSRF token");
    }
    const csrfCookies = extractSetCookies(csrfRes.headers);
    const cookieForLogin = mergeCookieHeader(req.headers.cookie, csrfCookies);

    const formBody = new URLSearchParams({
      csrfToken,
      username,
      password,
      redirect: "false",
      json: "true",
      callbackUrl: `http://${publicHost}/`,
    }).toString();

    const loginRes = await internalRequest(port, "/api/auth/callback/account", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieForLogin,
        accept: "application/json",
      },
      body: formBody,
      publicHost,
    });

    const loginSetCookies = extractSetCookies(loginRes.headers);
    const allSetCookies = [...csrfCookies, ...loginSetCookies];
    const sessionCookie = mergeCookieHeader(cookieForLogin, loginSetCookies);

    const user = await trpcQuery(port, "user.info", undefined, sessionCookie, publicHost);
    if (!user || !user.id) {
      throw new Error("Authentication failed: invalid username or password");
    }

    sendJson(
      res,
      200,
      {
        username: user.username,
        userId: user.id,
        workspaceId: user.currentWorkspaceId || user.workspaces?.[0]?.workspace?.id || null,
        action: actionTaken,
        loggedIn: true,
      },
      allSetCookies.length ? { "Set-Cookie": allSetCookies } : {},
    );
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionAddWebsiteAndVisit(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const cookie = req.headers.cookie || "";
    const { workspaceId } = await resolveCurrentUserAndWorkspace(
      port,
      cookie,
      publicHost,
      typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
    );

    const name =
      typeof body?.name === "string" && body.name.trim()
        ? body.name.trim()
        : "Dopame Test Website";
    const domain =
      typeof body?.domain === "string" && body.domain.trim()
        ? body.domain.trim()
        : publicHost;
    const visitUrl =
      typeof body?.visitUrl === "string" && body.visitUrl.trim()
        ? body.visitUrl.trim()
        : "/dopame-test";
    const eventName =
      typeof body?.eventName === "string" && body.eventName.trim()
        ? body.eventName.trim()
        : undefined;
    const visitCount = Math.min(
      10,
      Math.max(1, Number.isFinite(Number(body?.visitCount)) ? Math.floor(Number(body.visitCount)) : 1),
    );

    const existing = await trpcQuery(port, "website.all", { workspaceId }, cookie, publicHost);
    let website = Array.isArray(existing)
      ? existing.find((w: any) => w.name === name && w.domain === domain)
      : null;

    let created = false;
    if (!website) {
      website = await trpcMutate(
        port,
        "website.add",
        { workspaceId, name, domain },
        cookie,
        publicHost,
      );
      created = true;
    }

    let reported = 0;
    for (let i = 0; i < visitCount; i++) {
      const sendRes = await internalRequest(port, "/api/website/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
          "accept-language": "en-US,en;q=0.9",
        },
        body: JSON.stringify({
          type: "event",
          payload: {
            website: website.id,
            hostname: domain,
            language: "en-US",
            referrer: "",
            screen: "1280x800",
            title: `${name} Visit #${i + 1}`,
            url: i === 0 ? visitUrl : `${visitUrl}?step=${i + 1}`,
            ...(eventName ? { name: eventName } : {}),
          },
        }),
        publicHost,
      });
      if (sendRes.status >= 200 && sendRes.status < 300) {
        reported++;
      }
    }

    sendJson(res, 200, {
      workspaceId,
      websiteId: website.id,
      name: website.name,
      domain: website.domain,
      created,
      reportedVisits: reported,
      dashboardUrl: `/website/${website.id}`,
      testPageUrl: `/__acde/website-test?websiteId=${encodeURIComponent(website.id)}`,
    });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionCreateHttpMonitor(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const cookie = req.headers.cookie || "";
    const { workspaceId } = await resolveCurrentUserAndWorkspace(
      port,
      cookie,
      publicHost,
      typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
    );

    const defaultUrl = state.testEndpointPort
      ? `http://127.0.0.1:${state.testEndpointPort}/health`
      : `http://127.0.0.1:${port}/health`;
    const url =
      typeof body?.url === "string" && body.url.trim() ? body.url.trim() : defaultUrl;
    const name =
      typeof body?.name === "string" && body.name.trim()
        ? body.name.trim()
        : "Built-in Test Endpoint";
    const method =
      typeof body?.method === "string" && ["GET", "POST", "HEAD"].includes(body.method.toUpperCase())
        ? body.method.toLowerCase()
        : "get";
    const interval = Math.max(
      5,
      Math.min(3600, Number.isFinite(Number(body?.interval)) ? Math.floor(Number(body.interval)) : 20),
    );

    const monitor = await trpcMutate(
      port,
      "monitor.upsert",
      {
        workspaceId,
        name,
        type: "http",
        active: true,
        interval,
        maxRetries: 0,
        trendingMode: false,
        payload: {
          url,
          method,
          timeout: 10,
        },
      },
      cookie,
      publicHost,
    );

    // Trigger an immediate probe and wait briefly so data points are immediately visible
    try {
      await trpcMutate(
        port,
        "monitor.triggerMonitor",
        { workspaceId, monitorId: monitor.id },
        cookie,
        publicHost,
      );
      await sleep(300);
    } catch {
      // triggerMonitor is best-effort; runner also fires immediately on upsert
    }

    const recent = await trpcQuery(
      port,
      "monitor.recentData",
      { workspaceId, monitorId: monitor.id, take: 5 },
      cookie,
      publicHost,
    ).catch(() => []);

    sendJson(res, 200, {
      workspaceId,
      monitorId: monitor.id,
      name: monitor.name,
      url,
      interval: monitor.interval,
      recentPoints: Array.isArray(recent) ? recent.length : 0,
      latestValue: Array.isArray(recent) && recent.length ? recent[recent.length - 1].value : null,
      monitorUrl: `/monitor/${monitor.id}`,
    });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionCreateStatusPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const cookie = req.headers.cookie || "";
    const { workspaceId } = await resolveCurrentUserAndWorkspace(
      port,
      cookie,
      publicHost,
      typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
    );

    const title =
      typeof body?.title === "string" && body.title.trim()
        ? body.title.trim()
        : "System Status";
    const rawSlug =
      typeof body?.slug === "string" && body.slug.trim()
        ? body.slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "")
        : `status-${Date.now().toString(36)}`;
    const slug = rawSlug || `status-${Date.now().toString(36)}`;
    const description =
      typeof body?.description === "string"
        ? body.description
        : "Live HTTP monitoring status page powered by Tianji";

    let monitorIds: string[] = Array.isArray(body?.monitorIds)
      ? body.monitorIds.filter((id: unknown) => typeof id === "string" && id.trim())
      : [];

    if (monitorIds.length === 0) {
      const monitors = await trpcQuery(port, "monitor.all", { workspaceId }, cookie, publicHost);
      if (Array.isArray(monitors)) {
        monitorIds = monitors.map((m: any) => m.id);
      }
    }

    const monitorList = monitorIds.map((id) => ({
      id,
      showCurrent: true,
      showDetail: true,
    }));

    const page = await trpcMutate(
      port,
      "page.createPage",
      {
        workspaceId,
        type: "status",
        slug,
        title,
        description,
        monitorList,
        body: { groups: [] },
      },
      cookie,
      publicHost,
    );

    sendJson(res, 200, {
      workspaceId,
      pageId: page.id,
      slug: page.slug,
      title: page.title,
      monitorCount: monitorList.length,
      statusPageUrl: `/status/${page.slug}`,
      manageUrl: `/page/${page.slug}`,
    });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionRunCustomScript(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const cookie = req.headers.cookie || "";
    const { workspaceId } = await resolveCurrentUserAndWorkspace(
      port,
      cookie,
      publicHost,
      typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
    );

    const defaultCode = state.testEndpointPort
      ? `const res = await request({ url: 'http://127.0.0.1:${state.testEndpointPort}/health' });\nconsole.log('Test endpoint status:', res.status);\nreturn res.status === 200 ? 1 : -1;`
      : `console.log('Bun sandbox online');\nreturn 1;`;

    const code =
      typeof body?.code === "string" && body.code.trim() ? body.code : defaultCode;

    const result = await trpcMutate(
      port,
      "monitor.testCustomScript",
      { workspaceId, code },
      cookie,
      publicHost,
    );

    sendJson(res, 200, {
      workspaceId,
      sandboxEngine: "bun-node-vm",
      ...result,
    });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleExportReport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  const port = state.appTargetPort;
  if (!port) {
    sendJson(res, 503, { error: "Tianji backend is not ready" });
    return;
  }
  try {
    const u = new URL(req.url || "/__acde/export-report", `http://${publicHost}`);
    const format = u.searchParams.get("format") === "markdown" ? "markdown" : "json";
    const cookie = req.headers.cookie || "";
    const { user, workspaceId } = await resolveCurrentUserAndWorkspace(port, cookie, publicHost);

    const [websites, monitors, pages] = await Promise.all([
      trpcQuery(port, "website.all", { workspaceId }, cookie, publicHost).catch(() => []),
      trpcQuery(port, "monitor.all", { workspaceId }, cookie, publicHost).catch(() => []),
      trpcQuery(port, "page.getAllPages", { workspaceId, type: "all" }, cookie, publicHost).catch(() => []),
    ]);

    let webhooks: any[] = [];
    if (state.testEndpointPort) {
      const whRes = await internalRequest(state.testEndpointPort, "/__webhooks").catch(() => null);
      if (whRes?.json?.items) webhooks = whRes.json.items;
    }

    const report = {
      generatedAt: new Date().toISOString(),
      app: "Tianji for Dopame OS",
      user: { id: user.id, username: user.username },
      workspaceId,
      summary: {
        websites: Array.isArray(websites) ? websites.length : 0,
        monitors: Array.isArray(monitors) ? monitors.length : 0,
        pages: Array.isArray(pages) ? pages.length : 0,
        capturedWebhookAlerts: webhooks.length,
      },
      websites,
      monitors,
      pages,
      capturedWebhookAlerts: webhooks,
    };

    if (format === "markdown") {
      const md = [
        `# Tianji Observability Report`,
        ``,
        `- Generated: ${report.generatedAt}`,
        `- User: ${user.username} (\`${user.id}\`)`,
        `- Workspace: \`${workspaceId}\``,
        ``,
        `## Summary`,
        `- Websites: ${report.summary.websites}`,
        `- Monitors: ${report.summary.monitors}`,
        `- Status/Static Pages: ${report.summary.pages}`,
        `- Captured Local Webhook Alerts: ${report.summary.capturedWebhookAlerts}`,
        ``,
        `## Websites`,
        ...(Array.isArray(websites) && websites.length
          ? websites.map((w: any) => `- **${w.name}** (\`${w.domain}\`, id=\`${w.id}\`)`)
          : ["- (none)"]),
        ``,
        `## Monitors`,
        ...(Array.isArray(monitors) && monitors.length
          ? monitors.map((m: any) => `- **${m.name}** (${m.type}, interval=${m.interval}s, active=${m.active}, id=\`${m.id}\`)`)
          : ["- (none)"]),
        ``,
        `## Status Pages`,
        ...(Array.isArray(pages) && pages.length
          ? pages.map((p: any) => `- **${p.title}** (${p.type}, slug=\`${p.slug}\`)`)
          : ["- (none)"]),
      ].join("\n");
      const buf = Buffer.from(md, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": 'attachment; filename="tianji-report.md"',
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }

    sendJson(res, 200, report, {
      "Content-Disposition": 'attachment; filename="tianji-report.json"',
    });
  } catch (err) {
    sendJson(res, 401, { error: err instanceof Error ? err.message : String(err) });
  }
}
