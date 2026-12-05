// In-app Dopame OS floating assistant toolbar & local testing drawer (Test Endpoint, Webhook Sink,
// Bun VM Sandbox Tester, Website Tracking Test Page shortcut, Diagnostics & Export).
// Also adds a same-window fallback for window.open() in Dopame OS.
export const DESKTOP_BAR_JS = `(() => {
  if (window.__TIANJI_ACDE_BAR_MOUNTED__) return;
  window.__TIANJI_ACDE_BAR_MOUNTED__ = true;

  const softGo = (path) => {
    if (typeof window.__TIANJI_SOFT_NAVIGATE__ === "function") {
      window.__TIANJI_SOFT_NAVIGATE__(path);
      return;
    }
    try {
      window.history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch {}
  };

  // Dopame OS compatibility: redirect same-origin window.open calls via soft SPA navigation.
  const origOpen = window.open;
  window.open = function (url, target, features) {
    try {
      if (typeof url === "string" && url.trim()) {
        const parsed = new URL(url, window.location.origin);
        if (parsed.origin === window.location.origin) {
          softGo(parsed.pathname + parsed.search + parsed.hash);
          return window;
        }
      }
    } catch {}
    if (typeof origOpen === "function") {
      return origOpen.call(window, url, target, features);
    }
    return null;
  };

  const style = document.createElement("style");
  style.textContent = \`
    #tj-acde-pill {
      position: fixed; right: 14px; bottom: 14px; z-index: 2147483000;
      display: flex; align-items: center; gap: 6px;
      background: rgba(15, 23, 42, 0.94); color: #f8fafc;
      border: 1px solid #334155; border-radius: 999px;
      padding: 6px 10px; box-shadow: 0 8px 28px rgba(0,0,0,0.35);
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      font-size: 12px;
    }
    #tj-acde-pill button, #tj-acde-pill a {
      background: #1e293b; color: #e2e8f0; border: 1px solid #475569;
      border-radius: 999px; padding: 4px 10px; font-size: 12px; font-weight: 600;
      cursor: pointer; text-decoration: none; line-height: 1.2;
    }
    #tj-acde-pill button:hover, #tj-acde-pill a:hover { background: #2563eb; border-color: #3b82f6; color: #fff; }
    #tj-acde-drawer {
      position: fixed; right: 14px; bottom: 56px; z-index: 2147483001;
      width: 440px; max-width: calc(100vw - 28px); max-height: calc(100vh - 80px);
      overflow: auto; display: none;
      background: #0f172a; color: #e2e8f0; border: 1px solid #334155;
      border-radius: 14px; padding: 16px; box-shadow: 0 18px 48px rgba(0,0,0,0.48);
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      font-size: 13px;
    }
    #tj-acde-drawer.open { display: block; }
    #tj-acde-drawer h3 { margin: 0 0 8px; font-size: 15px; color: #f8fafc; display: flex; justify-content: space-between; align-items: center; }
    .tj-sec { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 12px; margin-bottom: 12px; }
    .tj-sec h4 { margin: 0 0 8px; font-size: 13px; color: #93c5fd; }
    .tj-code {
      background: #020617; border: 1px solid #1e293b; border-radius: 6px;
      padding: 6px 8px; font-family: ui-monospace, monospace; font-size: 11px;
      word-break: break-all; color: #cbd5e1; margin-bottom: 8px;
    }
    .tj-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .tj-btn {
      background: #334155; color: #f8fafc; border: 1px solid #475569;
      border-radius: 6px; padding: 5px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .tj-btn.primary { background: #2563eb; border-color: #3b82f6; }
    .tj-btn.danger { background: #b91c1c; border-color: #ef4444; }
    .tj-btn.ok { background: #15803d; border-color: #22c55e; }
    .tj-textarea {
      width: 100%; min-height: 76px; background: #020617; color: #e2e8f0;
      border: 1px solid #475569; border-radius: 6px; padding: 8px;
      font-family: ui-monospace, monospace; font-size: 11px; resize: vertical;
    }
    .tj-out {
      margin-top: 8px; background: #020617; border: 1px solid #1e293b; border-radius: 6px;
      padding: 8px; font-family: ui-monospace, monospace; font-size: 11px;
      white-space: pre-wrap; max-height: 140px; overflow: auto; color: #a7f3d0;
    }
  \`;
  document.head.appendChild(style);

  const pill = document.createElement("nav");
  pill.id = "tj-acde-pill";
  pill.setAttribute("aria-label", "Tianji Dopame Toolkit");
  pill.innerHTML = \`
    <button type="button" data-tj-nav="/website" aria-label="Go to Website Analytics">Websites</button>
    <button type="button" data-tj-nav="/monitor" aria-label="Go to Monitors">Monitors</button>
    <button type="button" data-tj-nav="/page" aria-label="Go to Status Pages">Status Pages</button>
    <button type="button" id="tj-open-track-test" aria-label="Open Built-in Website Tracking Test Page">Track Test</button>
    <button type="button" id="tj-toggle-drawer" aria-expanded="false" aria-controls="tj-acde-drawer" aria-label="Open Local Monitor Lab and Diagnostics">Lab &amp; Health</button>
  \`;
  document.body.appendChild(pill);

  pill.querySelectorAll("[data-tj-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-tj-nav");
      if (target) softGo(target);
    });
  });

  const trackModal = document.createElement("div");
  trackModal.id = "tj-track-modal";
  trackModal.setAttribute("role", "dialog");
  trackModal.setAttribute("aria-label", "Website Tracking Test Sandbox");
  trackModal.style.cssText = "display:none;position:fixed;inset:24px;z-index:2147483002;background:#0f172a;border:1px solid #334155;border-radius:14px;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,0.65);flex-direction:column;";
  trackModal.innerHTML = \`
    <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:#1e293b;border-bottom:1px solid #334155;color:#f8fafc;font-family:system-ui,sans-serif;font-size:13px;font-weight:600;">
      <span>Website Tracking Test Sandbox</span>
      <button type="button" id="tj-close-track-modal" class="tj-btn" aria-label="Close Website Tracking Test">Close</button>
    </div>
    <iframe id="tj-track-iframe" title="Website Tracking Test Sandbox" style="flex:1;width:100%;border:0;background:#0f172a;"></iframe>
  \`;
  document.body.appendChild(trackModal);
  document.getElementById("tj-open-track-test")?.addEventListener("click", () => {
    const iframe = document.getElementById("tj-track-iframe");
    if (iframe) iframe.setAttribute("src", "/__acde/website-test?t=" + Date.now());
    trackModal.style.display = "flex";
  });
  document.getElementById("tj-close-track-modal")?.addEventListener("click", () => {
    trackModal.style.display = "none";
  });

  const drawer = document.createElement("aside");
  drawer.id = "tj-acde-drawer";
  drawer.setAttribute("role", "dialog");
  drawer.setAttribute("aria-label", "Tianji Local Testing Lab and Diagnostics");
  drawer.innerHTML = \`
    <h3>
      <span>Tianji Local Lab (Dopame OS)</span>
      <button type="button" class="tj-btn" id="tj-close-drawer" aria-label="Close Lab Drawer">Close</button>
    </h3>

    <section class="tj-sec" aria-label="Built-in HTTP Test Endpoint">
      <h4>1. Built-in HTTP Test Endpoint</h4>
      <div class="tj-code" id="tj-ep-url">Loading...</div>
      <div id="tj-ep-meta" style="font-size:12px;color:#94a3b8;margin-bottom:6px;"></div>
      <div class="tj-row">
        <button type="button" class="tj-btn ok" id="tj-ep-200" aria-label="Set test endpoint to HTTP 200 OK">200 OK</button>
        <button type="button" class="tj-btn danger" id="tj-ep-500" aria-label="Simulate HTTP 500 failure">500 Error</button>
        <button type="button" class="tj-btn" id="tj-ep-slow" aria-label="Add 300ms latency">Slow 300ms</button>
        <button type="button" class="tj-btn primary" id="tj-ep-probe" aria-label="Run instant HTTP probe">Quick Probe</button>
        <button type="button" class="tj-btn" id="tj-ep-copy" aria-label="Copy test endpoint URL">Copy URL</button>
      </div>
      <div class="tj-out" id="tj-probe-out" style="display:none;"></div>
    </section>

    <section class="tj-sec" aria-label="Bun VM Sandbox Custom Script Tester">
      <h4>2. Custom Script Monitor Sandbox (Bun node:vm)</h4>
      <textarea id="tj-script-code" class="tj-textarea" aria-label="Custom monitor script code">console.log("Checking built-in endpoint from Bun sandbox");
const res = await request({ url: "__TEST_URL__" });
console.log("HTTP status:", res.status);
return res.status === 200 ? 1 : -1;</textarea>
      <div class="tj-row">
        <button type="button" class="tj-btn primary" id="tj-run-script" aria-label="Run custom monitor script in Bun sandbox">Run in Sandbox</button>
      </div>
      <div class="tj-out" id="tj-script-out" style="display:none;"></div>
    </section>

    <section class="tj-sec" aria-label="Local Webhook Alert Sink">
      <h4>3. Local Webhook Alert Sink</h4>
      <div class="tj-code" id="tj-wh-url">Loading...</div>
      <div class="tj-row">
        <button type="button" class="tj-btn" id="tj-wh-refresh" aria-label="Refresh captured webhook alerts">Refresh Alerts</button>
        <button type="button" class="tj-btn" id="tj-wh-clear" aria-label="Clear captured webhook alerts">Clear</button>
      </div>
      <div class="tj-out" id="tj-wh-out">No webhook alerts captured yet.</div>
    </section>

    <section class="tj-sec" aria-label="Runtime Diagnostics and Report Export">
      <h4>4. Diagnostics &amp; Report Export</h4>
      <div class="tj-row">
        <button type="button" class="tj-btn" id="tj-diag-btn" aria-label="Refresh service diagnostics">Check Diagnostics</button>
        <a class="tj-btn primary" href="/__acde/export-report?format=json" download="tianji-report.json" aria-label="Export JSON report">Export JSON</a>
        <a class="tj-btn" href="/__acde/export-report?format=markdown" download="tianji-report.md" aria-label="Export Markdown report">Export MD</a>
      </div>
      <div class="tj-out" id="tj-diag-out" style="display:none;"></div>
    </section>
  \`;
  document.body.appendChild(drawer);

  let currentTestUrl = "";
  const toggleBtn = document.getElementById("tj-toggle-drawer");
  const closeBtn = document.getElementById("tj-close-drawer");

  async function refreshEndpoint() {
    try {
      const r = await fetch("/__acde/test-endpoint", { cache: "no-store" });
      const d = await r.json();
      if (d && d.url) {
        currentTestUrl = d.url;
        document.getElementById("tj-ep-url").textContent = d.url;
        document.getElementById("tj-ep-meta").textContent =
          "Status: HTTP " + d.statusCode + " | Delay: " + d.delayMs + "ms | Hits: " + d.hits;
        const ta = document.getElementById("tj-script-code");
        if (ta && ta.value.includes("__TEST_URL__")) {
          ta.value = ta.value.replace("__TEST_URL__", d.url);
        }
      }
      if (d && d.webhookUrl) {
        document.getElementById("tj-wh-url").textContent = d.webhookUrl;
      }
    } catch (e) {}
  }

  async function patchEndpoint(patch) {
    await fetch("/__acde/test-endpoint", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    await refreshEndpoint();
  }

  async function refreshWebhooks() {
    try {
      const r = await fetch("/__acde/webhooks", { cache: "no-store" });
      const d = await r.json();
      const out = document.getElementById("tj-wh-out");
      if (d && Array.isArray(d.items) && d.items.length > 0) {
        out.textContent = d.items
          .slice(0, 10)
          .map((item) => "[" + item.receivedAt + "] " + item.title + "\\n" + item.content)
          .join("\\n---\\n");
      } else {
        out.textContent = "No webhook alerts captured yet.";
      }
    } catch (e) {}
  }

  function setDrawerOpen(open) {
    drawer.classList.toggle("open", open);
    toggleBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      refreshEndpoint();
      refreshWebhooks();
    }
  }

  toggleBtn.addEventListener("click", () => setDrawerOpen(!drawer.classList.contains("open")));
  closeBtn.addEventListener("click", () => setDrawerOpen(false));

  document.getElementById("tj-ep-200").addEventListener("click", () => patchEndpoint({ statusCode: 200, delayMs: 5 }));
  document.getElementById("tj-ep-500").addEventListener("click", () => patchEndpoint({ statusCode: 500, delayMs: 5 }));
  document.getElementById("tj-ep-slow").addEventListener("click", () => patchEndpoint({ statusCode: 200, delayMs: 300 }));
  document.getElementById("tj-ep-copy").addEventListener("click", async () => {
    if (!currentTestUrl) return;
    try {
      await navigator.clipboard.writeText(currentTestUrl);
      document.getElementById("tj-ep-copy").textContent = "Copied!";
      setTimeout(() => { document.getElementById("tj-ep-copy").textContent = "Copy URL"; }, 1200);
    } catch {}
  });
  document.getElementById("tj-ep-probe").addEventListener("click", async () => {
    const out = document.getElementById("tj-probe-out");
    out.style.display = "block";
    out.textContent = "Probing...";
    const r = await fetch("/__acde/quick-probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: currentTestUrl }),
    });
    const d = await r.json();
    out.textContent = JSON.stringify(d, null, 2);
    refreshEndpoint();
  });

  document.getElementById("tj-run-script").addEventListener("click", async () => {
    const out = document.getElementById("tj-script-out");
    out.style.display = "block";
    out.textContent = "Running in Bun VM sandbox...";
    const code = document.getElementById("tj-script-code").value;
    const r = await fetch("/__acde/actions/run-custom-script", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const d = await r.json();
    out.textContent = JSON.stringify(d, null, 2);
  });

  document.getElementById("tj-wh-refresh").addEventListener("click", refreshWebhooks);
  document.getElementById("tj-wh-clear").addEventListener("click", async () => {
    await fetch("/__acde/webhooks", { method: "DELETE" });
    refreshWebhooks();
  });

  document.getElementById("tj-diag-btn").addEventListener("click", async () => {
    const out = document.getElementById("tj-diag-out");
    out.style.display = "block";
    const r = await fetch("/__acde/diagnostics", { cache: "no-store" });
    const d = await r.json();
    out.textContent = JSON.stringify({
      ready: d.ready,
      runtime: d.runtime,
      services: d.services,
      endpoints: d.endpoints,
      uptimeSeconds: d.uptimeSeconds,
    }, null, 2);
  });
})();
`;
