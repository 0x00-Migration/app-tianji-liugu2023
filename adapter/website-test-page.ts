export function renderWebsiteTestPageHtml(initialWebsiteId = ""): string {
  const escapedId = initialWebsiteId.replace(/[^a-zA-Z0-9_-]/g, "");
  const trackerTag = escapedId
    ? `<script async defer src="/tracker.js" data-website-id="${escapedId}"></script>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tianji Website Tracking Test Page</title>
  <script type="module" src="/acde-actions-bridge.js"></script>
  ${trackerTag}
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0f172a; color: #e2e8f0; padding: 24px;
    }
    .wrap { max-width: 820px; margin: 0 auto; }
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 18px; gap: 12px; flex-wrap: wrap;
    }
    h1 { margin: 0; font-size: 22px; color: #f8fafc; }
    .card {
      background: #1e293b; border: 1px solid #334155; border-radius: 12px;
      padding: 20px; margin-bottom: 16px;
    }
    label { display: block; font-size: 13px; color: #94a3b8; margin-bottom: 6px; font-weight: 500; }
    select, input[type="text"] {
      width: 100%; padding: 9px 12px; border-radius: 8px;
      border: 1px solid #475569; background: #0f172a; color: #f8fafc;
      font-size: 14px;
    }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .btns { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
    button, a.btn {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 9px 14px; border-radius: 8px; border: 1px solid #475569;
      background: #334155; color: #f8fafc; font-size: 13px; font-weight: 600;
      cursor: pointer; text-decoration: none;
    }
    button.primary, a.btn.primary { background: #2563eb; border-color: #3b82f6; }
    button.success { background: #15803d; border-color: #22c55e; }
    button:hover, a.btn:hover { filter: brightness(1.1); }
    .log {
      background: #020617; border: 1px solid #1e293b; border-radius: 8px;
      padding: 12px; font-family: ui-monospace, monospace; font-size: 12px;
      min-height: 150px; max-height: 280px; overflow: auto; white-space: pre-wrap;
    }
    .hint { font-size: 12px; color: #94a3b8; margin-top: 8px; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <main class="wrap" role="main" aria-label="Tianji Website Analytics Test Page">
    <div class="topbar">
      <h1>Website Analytics Test Page (tracker.js)</h1>
      <div style="display:flex; gap:8px;">
        <a class="btn" href="/website" aria-label="Back to Tianji Websites">Back to Websites</a>
        <a class="btn primary" id="open-dashboard-link" href="/website" aria-label="Open Selected Website Analytics">Open Analytics</a>
      </div>
    </div>

    <section class="card" aria-label="Select target website">
      <div class="row">
        <div>
          <label for="website-select">Workspace Websites</label>
          <select id="website-select" aria-label="Workspace Websites">
            <option value="">Loading websites...</option>
          </select>
        </div>
        <div>
          <label for="website-id-input">Website ID (auto-filled or paste manually)</label>
          <input id="website-id-input" type="text" value="${escapedId}" placeholder="e.g. cm1234..." aria-label="Website ID" />
        </div>
      </div>
      <div class="btns">
        <button type="button" id="btn-load-tracker" class="primary" aria-label="Load tracker.js for selected website">Load /tracker.js &amp; Auto-Report</button>
        <button type="button" id="btn-refresh-sites" aria-label="Refresh websites list">Refresh List</button>
      </div>
      <p class="hint">Uses Tianji's real <code>/tracker.js</code> and <code>POST /api/website/send</code>. Events flush to PostgreSQL within ~2 seconds.</p>
    </section>

    <section class="card" aria-label="Report visit events">
      <div class="row">
        <div>
          <label for="visit-url">Simulated Page URL Path</label>
          <input id="visit-url" type="text" value="/test-landing?utm_source=dopame&utm_medium=desktop" aria-label="Simulated Page URL Path" />
        </div>
        <div>
          <label for="visit-title">Simulated Page Title</label>
          <input id="visit-title" type="text" value="Dopame Test Landing Page" aria-label="Simulated Page Title" />
        </div>
      </div>
      <div class="btns">
        <button type="button" class="primary" id="btn-pageview" aria-label="Report Pageview Visit">Report Pageview</button>
        <button type="button" class="success" id="btn-custom-event" aria-label="Report Custom Event">Report Custom Event (demo_click)</button>
        <button type="button" id="btn-journey" aria-label="Simulate 3-Page Visit Journey">Simulate 3-Page Journey</button>
      </div>
    </section>

    <section class="card" aria-label="Reporting log">
      <label for="event-log">Live Tracking Output</label>
      <div class="log" id="event-log" role="log" aria-live="polite">Ready. Select a website above and click "Report Pageview" or "Load /tracker.js".</div>
    </section>
  </main>

  <script>
    const selectEl = document.getElementById('website-select');
    const idInput = document.getElementById('website-id-input');
    const urlInput = document.getElementById('visit-url');
    const titleInput = document.getElementById('visit-title');
    const logEl = document.getElementById('event-log');
    const openLink = document.getElementById('open-dashboard-link');

    function appendLog(msg) {
      const ts = new Date().toISOString().slice(11, 19);
      logEl.textContent = '[' + ts + '] ' + msg + '\\n' + logEl.textContent;
    }

    function updateDashboardLink() {
      const wid = idInput.value.trim();
      openLink.href = wid ? '/website/' + encodeURIComponent(wid) : '/website';
    }

    async function loadWebsites() {
      try {
        const res = await fetch('/__acde/websites', { credentials: 'same-origin', cache: 'no-store' });
        const data = await res.json();
        selectEl.innerHTML = '';
        if (!res.ok || !Array.isArray(data.websites) || data.websites.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = data.error ? 'Sign in first (' + data.error + ')' : 'No websites yet — add one in Websites';
          selectEl.appendChild(opt);
          return;
        }
        for (const site of data.websites) {
          const opt = document.createElement('option');
          opt.value = site.id;
          opt.textContent = site.name + ' (' + site.domain + ') [' + site.id + ']';
          selectEl.appendChild(opt);
        }
        if (!idInput.value.trim() && data.websites[0]) {
          idInput.value = data.websites[0].id;
        } else if (idInput.value.trim()) {
          selectEl.value = idInput.value.trim();
        }
        updateDashboardLink();
        appendLog('Loaded ' + data.websites.length + ' website(s) from active workspace.');
      } catch (err) {
        appendLog('Failed to load websites: ' + err.message);
      }
    }

    selectEl.addEventListener('change', () => {
      if (selectEl.value) {
        idInput.value = selectEl.value;
        updateDashboardLink();
      }
    });
    idInput.addEventListener('input', updateDashboardLink);

    async function sendVisit(payload) {
      const wid = idInput.value.trim();
      if (!wid) {
        appendLog('ERROR: Please select a website or enter a Website ID first.');
        return;
      }
      const body = {
        type: 'event',
        payload: {
          website: wid,
          hostname: window.location.hostname || 'acde.local',
          language: navigator.language || 'en-US',
          referrer: '',
          screen: window.screen.width + 'x' + window.screen.height,
          title: payload.title || titleInput.value.trim() || 'Test Page',
          url: payload.url || urlInput.value.trim() || '/test-landing',
          ...(payload.name ? { name: payload.name } : {}),
          ...(payload.data ? { data: payload.data } : {}),
        },
      };
      const res = await fetch('/api/website/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) {
        appendLog('OK (' + res.status + ') reported ' + (payload.name ? 'event "' + payload.name + '"' : 'pageview ' + body.payload.url) + ' -> session token ' + text.slice(0, 20) + '...');
      } else {
        appendLog('FAILED (' + res.status + '): ' + text);
      }
    }

    document.getElementById('btn-refresh-sites').addEventListener('click', loadWebsites);
    document.getElementById('btn-load-tracker').addEventListener('click', () => {
      const wid = idInput.value.trim();
      if (!wid) {
        appendLog('ERROR: Enter or select a Website ID first.');
        return;
      }
      window.location.href = '/__acde/website-test?websiteId=' + encodeURIComponent(wid);
    });
    document.getElementById('btn-pageview').addEventListener('click', () => {
      sendVisit({ url: urlInput.value.trim(), title: titleInput.value.trim() });
    });
    document.getElementById('btn-custom-event').addEventListener('click', () => {
      sendVisit({
        url: urlInput.value.trim(),
        title: titleInput.value.trim(),
        name: 'demo_click',
        data: { source: 'dopame-test-page', ts: Date.now() },
      });
    });
    document.getElementById('btn-journey').addEventListener('click', async () => {
      await sendVisit({ url: '/', title: 'Home Page' });
      await sendVisit({ url: '/pricing', title: 'Pricing' });
      await sendVisit({ url: '/docs/getting-started', title: 'Docs', name: 'read_docs', data: { step: 3 } });
      appendLog('3-page visitor journey completed! Open Analytics in ~2s to view stats.');
    });

    if (idInput.value.trim()) {
      appendLog('tracker.js mounted for Website ID: ' + idInput.value.trim() + ' (automatic pageview fired on load).');
    }
    loadWebsites();
  </script>
</body>
</html>`;
}
