#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BACKEND_DIR = path.join(PROJECT_ROOT, ".acde", "backend");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function unixRequest(sockPath, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : undefined;
    const headers = {
      host: "acde.local",
      ...(opts.headers || {}),
    };
    if (bodyBuf) headers["content-length"] = String(bodyBuf.length);

    const req = http.request(
      {
        socketPath: sockPath,
        path: reqPath,
        method: opts.method || "GET",
        headers,
        timeout: 20_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Socket request timed out: ${reqPath}`));
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function extractCookieHeader(existing, setCookieHeader) {
  const jar = new Map();
  if (existing) {
    for (const part of existing.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
  }
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const sc of list) {
    const first = sc.split(";")[0] || "";
    const i = first.indexOf("=");
    if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function launchBackend(dataDir, sockDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.rmSync(sockDir, { recursive: true, force: true });
  fs.mkdirSync(sockDir, { recursive: true });

  const child = spawn(
    process.execPath,
    ["--preload", "./acde-listen.js", "server.js"],
    {
      cwd: BACKEND_DIR,
      env: {
        ...process.env,
        ACDE_APP_ID: "tianji",
        ACDE_APP_DATA: dataDir,
        ACDE_APP_SOCKETS: sockDir,
        PORT: "3000",
        NODE_ENV: "production",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));

  const sockPath = path.join(sockDir, "3000.sock");
  const deadline = Date.now() + 90_000;
  let lastStatus = null;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Backend exited early (${child.exitCode}):\n${logs.join("")}`,
      );
    }
    if (fs.existsSync(sockPath)) {
      try {
        const res = await unixRequest(sockPath, "/__acde/status");
        lastStatus = res.json;
        if (res.json?.ready) {
          console.log(`[e2e] Backend READY! Services:`, res.json.services);
          return { child, sockPath, logs };
        }
        if (res.json?.phase === "failed") {
          throw new Error(`Backend boot failed: ${res.json.error}\n${logs.join("")}`);
        }
      } catch (e) {
        if (String(e.message).includes("Backend boot failed")) throw e;
      }
    }
    await sleep(500);
  }
  throw new Error(
    `Timed out waiting for ready. Last status: ${JSON.stringify(lastStatus)}\n${logs.join("")}`,
  );
}

async function stopBackend(child) {
  if (!child || child.exitCode !== null) return;
  const t0 = Date.now();
  child.kill("SIGTERM");
  while (child.exitCode === null && Date.now() - t0 < 5000) {
    await sleep(50);
  }
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await sleep(200);
    throw new Error("Backend did not exit cleanly within 5s after SIGTERM");
  }
  console.log(`[e2e] Backend shut down cleanly in ${Date.now() - t0}ms (code=${child.exitCode})`);
}

async function main() {
  assert(
    fs.existsSync(path.join(BACKEND_DIR, "server.js")),
    "Missing .acde/backend/server.js — run `acdev build` first",
  );
  assert(
    fs.existsSync(path.join(PROJECT_ROOT, ".acde", "web", "acde-actions-bridge.js")),
    "Missing .acde/web/acde-actions-bridge.js",
  );
  assert(
    fs.existsSync(path.join(PROJECT_ROOT, ".acde", "web", "tracker.js")),
    "Missing .acde/web/tracker.js",
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tianji-e2e-data-"));
  const sockDir = path.join(os.tmpdir(), `tj-e2e-sock-${process.pid}`);

  let instance = null;
  try {
    // =========================================================================
    // PASS 1: Clean First Boot + Full Core & Bonus Verification
    // =========================================================================
    console.log("\n=== PASS 1: Fresh Clean Install ===");
    instance = await launchBackend(dataDir, sockDir);
    const { sockPath } = instance;

    // 1. HTML entry & injected scripts
    const homeRes = await unixRequest(sockPath, "/", {
      headers: { accept: "text/html" },
    });
    assert(homeRes.status === 200, `GET / returned ${homeRes.status}`);
    assert(homeRes.text.includes("/acde-actions-bridge.js"), "Missing actions bridge tag in HTML");
    assert(homeRes.text.includes("/__acde/desktop-bar.js"), "Missing desktop bar tag in HTML");
    console.log("[e2e] 1. Entry HTML + actions bridge + desktop bar verified");

    // 2. Register & Login (Core #1)
    const regRes = await unixRequest(sockPath, "/__acde/actions/register-or-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "e2e_tester",
        password: "StrongPassword123!",
        mode: "register",
      }),
    });
    assert(regRes.status === 200 && regRes.json?.loggedIn, `Register failed: ${regRes.text}`);
    assert(regRes.json.action === "register", `Expected register action, got ${regRes.json.action}`);
    let cookie = extractCookieHeader("", regRes.headers["set-cookie"]);
    assert(cookie.includes("session-token"), `Expected Auth.js session cookie, got: ${cookie}`);
    const workspaceId = regRes.json.workspaceId;
    assert(workspaceId, "Expected workspaceId from registration");
    console.log(`[e2e] 2. Registered user e2e_tester (workspaceId=${workspaceId})`);

    // 3. Add Website & Report Visits (Core #2)
    const testPageRes = await unixRequest(sockPath, "/__acde/website-test", {
      headers: { cookie, accept: "text/html" },
    });
    assert(testPageRes.status === 200 && testPageRes.text.includes("/tracker.js"), "Website test page failed");

    const siteRes = await unixRequest(sockPath, "/__acde/actions/add-website-and-visit", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Dopame Test Site",
        domain: "acde.local",
        visitUrl: "/e2e-landing",
        visitCount: 3,
      }),
    });
    assert(siteRes.status === 200 && siteRes.json?.websiteId, `Add website failed: ${siteRes.text}`);
    assert(siteRes.json.reportedVisits === 3, `Expected 3 reported visits, got ${siteRes.json.reportedVisits}`);
    const websiteId = siteRes.json.websiteId;

    // Wait for batchWriter (2s flush interval) and verify real PostgreSQL website stats
    await sleep(2800);
    const now = Date.now();
    const statsInput = encodeURIComponent(
      JSON.stringify({
        workspaceId,
        websiteId,
        startAt: now - 3600_000,
        endAt: now + 60_000,
      }),
    );
    const statsRes = await unixRequest(sockPath, `/trpc/website.stats?input=${statsInput}`, {
      headers: { cookie },
    });
    assert(statsRes.status === 200, `website.stats failed: ${statsRes.text}`);
    const pageviews = statsRes.json?.result?.data?.pageviews?.value ?? 0;
    assert(pageviews >= 3, `Expected >= 3 pageviews persisted in PG, got ${pageviews}`);
    console.log(`[e2e] 3. Website created (${websiteId}) & ${pageviews} pageviews persisted in PostgreSQL`);

    // 4. Built-in Test Endpoint + HTTP Monitor + Webhook Alert (Core #3 + Alerts)
    const epRes = await unixRequest(sockPath, "/__acde/test-endpoint");
    assert(epRes.status === 200 && epRes.json?.url && epRes.json?.webhookUrl, `Test endpoint check failed: ${epRes.text}`);
    const { url: testUrl, webhookUrl } = epRes.json;

    // Create Webhook Notification pointing to local sink
    const notifRes = await unixRequest(sockPath, "/trpc/notification.upsert", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        workspaceId,
        name: "Local Webhook Sink",
        type: "webhook",
        payload: { webhookUrl },
      }),
    });
    assert(notifRes.status === 200 && notifRes.json?.result?.data?.id, `Notification upsert failed: ${notifRes.text}`);
    const notificationId = notifRes.json.result.data.id;

    // Create HTTP Monitor targeting built-in test endpoint
    const monRes = await unixRequest(sockPath, "/__acde/actions/create-http-monitor", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Local Test API",
        url: testUrl,
        method: "GET",
        interval: 20,
      }),
    });
    assert(monRes.status === 200 && monRes.json?.monitorId, `Create HTTP monitor failed: ${monRes.text}`);
    assert(monRes.json.latestValue >= 1, `Expected positive latency >= 1ms, got ${monRes.json.latestValue}`);
    const monitorId = monRes.json.monitorId;

    // Attach notification to monitor, simulate HTTP 500 -> trigger -> verify DOWN & webhook alert!
    await unixRequest(sockPath, "/trpc/monitor.upsert", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        id: monitorId,
        workspaceId,
        name: "Local Test API",
        type: "http",
        active: true,
        interval: 20,
        maxRetries: 0,
        trendingMode: false,
        notificationIds: [notificationId],
        payload: { url: testUrl, method: "get", timeout: 10 },
      }),
    });
    await unixRequest(sockPath, "/__acde/test-endpoint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ statusCode: 500, delayMs: 5 }),
    });
    await unixRequest(sockPath, "/trpc/monitor.triggerMonitor", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ workspaceId, monitorId }),
    });
    await sleep(800);

    const whRes = await unixRequest(sockPath, "/__acde/webhooks");
    assert(
      whRes.status === 200 && Array.isArray(whRes.json?.items) && whRes.json.items.length >= 1,
      `Expected >= 1 webhook alert on HTTP 500 failure, got: ${whRes.text}`,
    );
    console.log(`[e2e] 4. HTTP monitor (${monitorId}) UP (${monRes.json.latestValue}ms) -> 500 DOWN -> Webhook alert captured!`);

    // Restore 200 OK & trigger recovery
    await unixRequest(sockPath, "/__acde/test-endpoint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ statusCode: 200, delayMs: 5 }),
    });
    await unixRequest(sockPath, "/trpc/monitor.triggerMonitor", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ workspaceId, monitorId }),
    });
    await sleep(500);

    // 5. Bun-compatible Custom Script Monitor Sandbox (isolated-vm replacement)
    const scriptRes = await unixRequest(sockPath, "/__acde/actions/run-custom-script", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        code: `
          console.log("isolated?", typeof process, typeof Bun);
          const r = await request({ url: ${JSON.stringify(testUrl)} });
          console.log("status", r.status, "ok", r.data && r.data.ok);
          if (typeof process !== "undefined" || typeof Bun !== "undefined") return -999;
          return r.status === 200 ? 200 : -1;
        `,
      }),
    });
    assert(scriptRes.status === 200, `Custom script failed: ${scriptRes.text}`);
    assert(scriptRes.json?.result === 200, `Expected sandbox result 200, got: ${scriptRes.text}`);
    assert(Array.isArray(scriptRes.json?.logger) && scriptRes.json.logger.length >= 2, "Expected captured console logs");
    console.log(`[e2e] 5. Bun VM sandbox (isolated-vm replacement) verified (result=200, process/Bun isolated, logs=${scriptRes.json.logger.length})`);

    // 6. Status Page & Monitor Results (Core #4)
    const pageRes = await unixRequest(sockPath, "/__acde/actions/create-status-page", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        title: "Dopame System Status",
        slug: "dopame-status",
        monitorIds: [monitorId],
      }),
    });
    assert(pageRes.status === 200 && pageRes.json?.slug === "dopame-status", `Create status page failed: ${pageRes.text}`);

    const statusHtml = await unixRequest(sockPath, "/status/dopame-status", {
      headers: { accept: "text/html" },
    });
    assert(statusHtml.status === 200, `GET /status/dopame-status returned ${statusHtml.status}`);

    const pubPage = await unixRequest(
      sockPath,
      `/trpc/page.getPageInfo?input=${encodeURIComponent(JSON.stringify({ slug: "dopame-status" }))}`,
    );
    assert(pubPage.status === 200 && pubPage.json?.result?.data?.title === "Dopame System Status", "Public status page query failed");
    const pubMon = await unixRequest(
      sockPath,
      `/trpc/monitor.getPublicInfo?input=${encodeURIComponent(JSON.stringify({ monitorIds: [monitorId] }))}`,
    );
    assert(pubMon.status === 200 && pubMon.json?.result?.data?.length === 1, "Public monitor info query failed");
    console.log("[e2e] 6. Status page /status/dopame-status created & displaying monitor results");

    // 7. Quick Probe, Diagnostics, Report Export
    const probeRes = await unixRequest(sockPath, "/__acde/quick-probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: testUrl }),
    });
    assert(probeRes.status === 200 && probeRes.json?.statusCode === 200, "Quick probe failed");

    const diagRes = await unixRequest(sockPath, "/__acde/diagnostics");
    assert(diagRes.status === 200 && diagRes.json?.ready === true, "Diagnostics failed");

    const expJson = await unixRequest(sockPath, "/__acde/export-report?format=json", {
      headers: { cookie },
    });
    assert(expJson.status === 200 && expJson.json?.summary?.websites >= 1 && expJson.json?.summary?.monitors >= 1 && expJson.json?.summary?.pages >= 1, `Export JSON failed: ${expJson.text}`);

    const expMd = await unixRequest(sockPath, "/__acde/export-report?format=markdown", {
      headers: { cookie },
    });
    assert(expMd.status === 200 && expMd.text.includes("# Tianji Observability Report"), "Export Markdown failed");
    console.log("[e2e] 7. Quick Probe, Diagnostics & JSON/Markdown Report Export verified");

    // =========================================================================
    // SHUTDOWN + RESTART PERSISTENCE + PASS 2
    // =========================================================================
    console.log("\n=== RESTART & PASS 2: Persistence Verification ===");
    await stopBackend(instance.child);
    instance = null;

    instance = await launchBackend(dataDir, sockDir);
    const sockPath2 = instance.sockPath;

    // Login with existing user (NO registration)
    const loginRes = await unixRequest(sockPath2, "/__acde/actions/register-or-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "e2e_tester",
        password: "StrongPassword123!",
        mode: "login",
      }),
    });
    assert(loginRes.status === 200 && loginRes.json?.loggedIn && loginRes.json.action === "login", `Login after restart failed: ${loginRes.text}`);
    const cookie2 = extractCookieHeader("", loginRes.headers["set-cookie"]);
    assert(loginRes.json.workspaceId === workspaceId, "Workspace ID mismatch after restart");

    // Verify websites, monitors, status pages, and historical pageviews persisted!
    const exp2 = await unixRequest(sockPath2, "/__acde/export-report?format=json", {
      headers: { cookie: cookie2 },
    });
    assert(exp2.status === 200, `Export after restart failed: ${exp2.text}`);
    assert(exp2.json.summary.websites === 1, `Expected 1 persisted website, got ${exp2.json.summary.websites}`);
    assert(exp2.json.summary.monitors === 1, `Expected 1 persisted monitor, got ${exp2.json.summary.monitors}`);
    assert(exp2.json.summary.pages === 1, `Expected 1 persisted status page, got ${exp2.json.summary.pages}`);

    // Pass 2: report 2 more visits, verify total >= 5, trigger monitor, run custom script, check status page
    const siteRes2 = await unixRequest(sockPath2, "/__acde/actions/add-website-and-visit", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie2 },
      body: JSON.stringify({
        name: "Dopame Test Site",
        domain: "acde.local",
        visitUrl: "/pass2-check",
        visitCount: 2,
      }),
    });
    assert(siteRes2.status === 200 && siteRes2.json.created === false && siteRes2.json.websiteId === websiteId, "Expected existing website reused in Pass 2");
    await sleep(2800);

    const statsInput2 = encodeURIComponent(
      JSON.stringify({
        workspaceId,
        websiteId,
        startAt: now - 3600_000,
        endAt: Date.now() + 60_000,
      }),
    );
    const statsRes2 = await unixRequest(sockPath2, `/trpc/website.stats?input=${statsInput2}`, {
      headers: { cookie: cookie2 },
    });
    const pv2 = statsRes2.json?.result?.data?.pageviews?.value ?? 0;
    assert(pv2 >= 5, `Expected >= 5 cumulative pageviews across restart, got ${pv2}`);

    const ep2 = await unixRequest(sockPath2, "/__acde/test-endpoint");
    const mon2 = await unixRequest(sockPath2, "/__acde/actions/create-http-monitor", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie2 },
      body: JSON.stringify({ name: "Pass 2 Test Endpoint", url: ep2.json.url }),
    });
    assert(mon2.status === 200 && mon2.json.latestValue >= 1, `Pass 2 HTTP monitor failed: ${mon2.text}`);

    const scriptRes2 = await unixRequest(sockPath2, "/__acde/actions/run-custom-script", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie2 },
      body: JSON.stringify({}),
    });
    assert(scriptRes2.status === 200 && scriptRes2.json.result === 1, `Pass 2 default custom script failed: ${scriptRes2.text}`);

    const pubPage2 = await unixRequest(
      sockPath2,
      `/trpc/page.getPageInfo?input=${encodeURIComponent(JSON.stringify({ slug: "dopame-status" }))}`,
    );
    assert(pubPage2.status === 200 && pubPage2.json?.result?.data?.slug === "dopame-status", "Persisted status page missing after restart");

    console.log(`[e2e] PASS 2 & PERSISTENCE VERIFIED! (cumulative pageviews=${pv2}, monitors=2, statusPage=dopame-status)`);
    console.log("\nALL E2E CHECKS PASSED 100%!");
  } finally {
    if (instance?.child) {
      await stopBackend(instance.child).catch(() => {});
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\n[e2e] FAILED:", err);
  process.exit(1);
});
