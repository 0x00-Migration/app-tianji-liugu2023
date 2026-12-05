// Local static ES module served at /acde-actions-bridge.js (.acde/web/acde-actions-bridge.js)
// Loaded on the startup screen, Tianji SPA pages, and the built-in Website Tracking Test Page.
import { actions } from "acde:actions";

async function waitUntilReady(call) {
  for (let i = 0; i < 150; i++) {
    if (call && call.signal && call.signal.aborted) {
      throw new Error("Action cancelled");
    }
    try {
      const r = await fetch("/__acde/status", {
        cache: "no-store",
        signal: call && call.signal,
      });
      if (r.ok) {
        const d = await r.json();
        if (d && d.ready) return;
        if (d && d.phase === "failed") {
          throw new Error(d.error || "Tianji backend failed to start");
        }
        if (call && typeof call.progress === "function") {
          call.progress(
            Math.min(0.8, 0.1 + i * 0.01),
            d && d.phase ? "Waiting for Tianji: " + d.phase : "Starting Tianji...",
          );
        }
      }
    } catch (err) {
      if (call && call.signal && call.signal.aborted) throw err;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error("Timed out waiting for Tianji services to become ready");
}

async function callBackendJson(path, options, call) {
  const res = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    signal: call && call.signal,
    ...options,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

function softNavigate(targetPath) {
  if (typeof window.__TIANJI_SOFT_NAVIGATE__ === "function") {
    window.__TIANJI_SOFT_NAVIGATE__(targetPath);
    return;
  }
  try {
    window.history.pushState(null, "", targetPath);
    window.dispatchEvent(new PopStateEvent("popstate"));
  } catch {
    // ignore
  }
}

if (
  !window.__TIANJI_ACDE_ACTIONS_REGISTERED__ &&
  actions &&
  typeof actions.handle === "function"
) {
  window.__TIANJI_ACDE_ACTIONS_REGISTERED__ = true;

  // 1. register_or_login
  actions.handle("register_or_login", async (args, call) => {
    if (!args || typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const username = typeof args.username === "string" ? args.username.trim() : "";
    const password = typeof args.password === "string" ? args.password : "";
    const mode = typeof args.mode === "string" ? args.mode.toLowerCase() : "auto";
    if (!username) {
      return { error: { code: "bad_args", message: "username is required" } };
    }
    if (!password) {
      return { error: { code: "bad_args", message: "password is required" } };
    }
    if (!["auto", "register", "login"].includes(mode)) {
      return { error: { code: "bad_args", message: "mode must be auto, register, or login" } };
    }
    try {
      await waitUntilReady(call);
      const res = await callBackendJson(
        "/__acde/actions/register-or-login",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password, mode }),
        },
        call,
      );
      if (!res.ok || !res.json?.loggedIn) {
        return {
          error: {
            code: "auth_failed",
            message: res.json?.error || res.text || "Authentication failed",
          },
        };
      }
      if (args.navigateToDashboard !== false) {
        setTimeout(() => {
          softNavigate("/website");
        }, 120);
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  // 2. add_website_and_report_visit
  actions.handle("add_website_and_report_visit", async (args, call) => {
    const payload = args && typeof args === "object" ? args : {};
    try {
      await waitUntilReady(call);
      const res = await callBackendJson(
        "/__acde/actions/add-website-and-visit",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: typeof payload.name === "string" ? payload.name : undefined,
            domain: typeof payload.domain === "string" ? payload.domain : undefined,
            visitUrl: typeof payload.visitUrl === "string" ? payload.visitUrl : undefined,
            eventName: typeof payload.eventName === "string" ? payload.eventName : undefined,
            visitCount: typeof payload.visitCount === "number" ? payload.visitCount : 1,
          }),
        },
        call,
      );
      if (!res.ok) {
        return {
          error: {
            code: "failed",
            message: res.json?.error || res.text || "Failed to add website or report visit",
          },
        };
      }
      if (payload.navigateToWebsite && res.json?.dashboardUrl) {
        setTimeout(() => {
          softNavigate(res.json.dashboardUrl);
        }, 120);
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  // 3. create_http_monitor
  actions.handle("create_http_monitor", async (args, call) => {
    const payload = args && typeof args === "object" ? args : {};
    try {
      await waitUntilReady(call);
      const res = await callBackendJson(
        "/__acde/actions/create-http-monitor",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: typeof payload.name === "string" ? payload.name : undefined,
            url: typeof payload.url === "string" ? payload.url : undefined,
            method: typeof payload.method === "string" ? payload.method : "GET",
            interval: typeof payload.interval === "number" ? payload.interval : 20,
          }),
        },
        call,
      );
      if (!res.ok) {
        return {
          error: {
            code: "failed",
            message: res.json?.error || res.text || "Failed to create HTTP monitor",
          },
        };
      }
      if (payload.navigateToMonitor && res.json?.monitorUrl) {
        setTimeout(() => {
          softNavigate(res.json.monitorUrl);
        }, 120);
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  // 4. create_status_page
  actions.handle("create_status_page", async (args, call) => {
    const payload = args && typeof args === "object" ? args : {};
    try {
      await waitUntilReady(call);
      const res = await callBackendJson(
        "/__acde/actions/create-status-page",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: typeof payload.title === "string" ? payload.title : undefined,
            slug: typeof payload.slug === "string" ? payload.slug : undefined,
            description: typeof payload.description === "string" ? payload.description : undefined,
            monitorIds: Array.isArray(payload.monitorIds) ? payload.monitorIds : undefined,
          }),
        },
        call,
      );
      if (!res.ok) {
        return {
          error: {
            code: "failed",
            message: res.json?.error || res.text || "Failed to create status page",
          },
        };
      }
      if (payload.openStatusPage !== false && res.json?.statusPageUrl) {
        setTimeout(() => {
          softNavigate(res.json.statusPageUrl);
        }, 120);
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  // 5. run_custom_script_monitor_test
  actions.handle("run_custom_script_monitor_test", async (args, call) => {
    const payload = args && typeof args === "object" ? args : {};
    try {
      await waitUntilReady(call);
      const res = await callBackendJson(
        "/__acde/actions/run-custom-script",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: typeof payload.code === "string" ? payload.code : undefined,
          }),
        },
        call,
      );
      if (!res.ok) {
        return {
          error: {
            code: "failed",
            message: res.json?.error || res.text || "Custom script sandbox execution failed",
          },
        };
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  // 6. control_test_endpoint
  actions.handle("control_test_endpoint", async (args, call) => {
    const payload = args && typeof args === "object" ? args : {};
    try {
      await waitUntilReady(call);
      const hasMutation =
        typeof payload.statusCode === "number" ||
        typeof payload.delayMs === "number" ||
        payload.resetHits === true;

      const res = await callBackendJson(
        "/__acde/test-endpoint",
        hasMutation
          ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...(typeof payload.statusCode === "number" ? { statusCode: payload.statusCode } : {}),
                ...(typeof payload.delayMs === "number" ? { delayMs: payload.delayMs } : {}),
                ...(payload.resetHits === true ? { resetHits: true } : {}),
              }),
            }
          : { method: "GET" },
        call,
      );
      if (!res.ok) {
        return {
          error: {
            code: "failed",
            message: res.json?.error || res.text || "Failed to control test endpoint",
          },
        };
      }
      return { ok: true, output: res.json };
    } catch (err) {
      return {
        error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
      };
    }
  });
}
