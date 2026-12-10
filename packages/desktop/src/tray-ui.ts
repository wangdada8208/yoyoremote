/** YoYoRemote v9 — Local desktop control console HTML (zero-build, server-rendered). */

export interface TraySessionView {
  sessionId: string;
  guestName: string;
  roomId?: string;
  mode?: string;
  connectedAt?: number;
  activePath?: string;
}

export interface TrayPermissionView {
  name: string;
  status: string;
  detail?: string;
}

export interface TrayStatusView {
  deviceId: string;
  deviceName: string;
  platform: string;
  version: string;
  assistCode: string;
  assistCodeFormatted: string;
  allowRemote: boolean;
  locked: boolean;
  serviceStatus: string;
  serviceManager?: string;
  serviceRunning?: boolean;
  checkUpdateAvailable?: boolean;
  sessions: TraySessionView[];
  permissions: TrayPermissionView[];
  uptimeSec?: number;
}

export interface TrayUiOptions {
  csrfToken: string;
  status: TrayStatusView;
  host?: string;
  port?: number;
  autoOpen?: boolean;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}

function statusPill(status: string): string {
  const s = String(status || "unknown").toLowerCase();
  if (s === "granted" || s === "running" || s === "ok" || s === "connected") return "ok";
  if (s === "denied" || s === "failed" || s === "error") return "bad";
  if (s === "unknown" || s === "checking" || s === "pending") return "warn";
  if (s === "not_required") return "muted";
  return "muted";
}

function renderSessions(sessions: TraySessionView[]): string {
  if (!sessions.length) {
    return `<li class="session empty"><span class="muted">No active sessions</span></li>`;
  }
  return sessions
    .map((session) => {
      const connected = session.connectedAt
        ? new Date(session.connectedAt).toLocaleTimeString()
        : "just now";
      const path = session.activePath ? ` · ${escapeHtml(session.activePath)}` : "";
      const mode = session.mode ? ` · ${escapeHtml(session.mode)}` : "";
      return `<li class="session" data-session-id="${escapeAttr(session.sessionId)}">
        <div class="session-main">
          <strong>${escapeHtml(session.guestName)}</strong>
          <span class="muted">${escapeHtml(session.sessionId)} · since ${escapeHtml(connected)}${escapeHtml(mode)}${escapeHtml(path)}</span>
        </div>
        <div class="row">
          <button type="button" class="btn danger small" data-action="disconnect_session" data-session-id="${escapeAttr(session.sessionId)}">Disconnect</button>
          <button type="button" class="btn small" data-action="lock_screen">Lock Screen</button>
        </div>
      </li>`;
    })
    .join("\n");
}

function renderPermissions(items: TrayPermissionView[]): string {
  if (!items.length) return `<li class="muted">No permission data</li>`;
  return items
    .map((item) => {
      const pill = statusPill(item.status);
      const locked = item.status === "denied" || item.status === "unknown";
      return `<li class="perm">
        <span class="badge ${pill}">${escapeHtml(item.status)}</span>
        <div><strong>${escapeHtml(item.name)}</strong>${item.detail ? `<div class="muted">${escapeHtml(item.detail)}</div>` : ""}</div>
        ${locked ? `<span class="muted small">locked</span>` : ""}
      </li>`;
    })
    .join("\n");
}

export function renderTrayHtml(options: TrayUiOptions): string {
  const status = options.status;
  const serviceLabel = status.serviceStatus || (status.serviceRunning ? "running" : "stopped");
  const servicePill = statusPill(serviceLabel);
  const allowChecked = status.allowRemote ? "checked" : "";
  const allowOff = status.allowRemote ? "" : "off";
  const updateNote = status.checkUpdateAvailable ? `<span class="badge warn">update available</span>` : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>YoYoRemote — ${escapeHtml(status.deviceName)}</title>
<style>
:root{color-scheme:dark;--bg:#0b0e14;--card:rgba(255,255,255,.06);--line:rgba(255,255,255,.12);--text:#e6edf3;--muted:#8b98a5;--accent:#4da3ff;--ok:#3fb68b;--warn:#e3b341;--bad:#f85149}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(1200px 600px at 20% -10%,#1b2a4a 0,transparent 60%),radial-gradient(900px 500px at 90% 110%,#14251d 0,transparent 55%),var(--bg);color:var(--text);min-height:100vh}
.wrap{max-width:760px;margin:0 auto;padding:28px 18px 48px}h1{font-size:22px;margin:0 0 4px}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 12px}
.sub{color:var(--muted);margin:0 0 22px;font-size:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin:0 0 14px;backdrop-filter:blur(14px);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;letter-spacing:.08em;font-weight:700;margin:8px 0 4px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.btn{background:rgba(77,163,255,.16);color:var(--text);border:1px solid rgba(77,163,255,.45);border-radius:10px;padding:9px 14px;font-size:14px;cursor:pointer}
.btn:hover{background:rgba(77,163,255,.28)}.btn.danger{background:rgba(248,81,73,.14);border-color:rgba(248,81,73,.5)}.btn.small{padding:6px 10px;font-size:13px}
.badge{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;font-size:12px;border:1px solid var(--line);background:rgba(255,255,255,.06)}
.badge.ok{color:var(--ok);border-color:rgba(63,182,139,.5)}.badge.warn{color:var(--warn);border-color:rgba(227,179,65,.5)}.badge.bad{color:var(--bad);border-color:rgba(248,81,73,.5)}
.muted{color:var(--muted)}.small{font-size:12px}
ul{list-style:none;margin:0;padding:0}.session,.perm{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.session:first-child,.perm:first-child{border-top:none}.session-main{display:flex;flex-direction:column;gap:2px}
.switch{display:inline-flex;align-items:center;gap:10px;cursor:pointer;font-size:15px}
.switch input{width:20px;height:20px;accent-color:var(--accent)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:640px){.grid{grid-template-columns:1fr}.code{font-size:28px}}
.kv{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid var(--line)}.kv:first-child{border-top:none}
#toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#161b22;border:1px solid var(--line);color:var(--text);padding:10px 16px;border-radius:999px;opacity:0;pointer-events:none;transition:opacity .2s}#toast.show{opacity:1}
</style>
</head>
<body>
<main class="wrap" data-device-id="${escapeAttr(status.deviceId)}" data-platform="${escapeAttr(status.platform)}">
  <h1>YoYoRemote</h1>
  <p class="sub">${escapeHtml(status.deviceName)} · ${escapeHtml(status.platform)} · v${escapeHtml(status.version)} · local tray console</p>

  <section class="card" aria-label="Guest Assist">
    <h2>Guest Assist Code</h2>
    <div class="code" id="assist-code" data-code="${escapeAttr(status.assistCode)}">${escapeHtml(status.assistCodeFormatted)}</div>
    <p class="muted small">Share this 9-digit code so a guest can request assistance. Never share it publicly.</p>
    <div class="row">
      <button type="button" class="btn" id="copy-assist" data-action="copy_assist_code">Copy code</button>
      <button type="button" class="btn" id="refresh-assist" data-action="refresh_assist_code">Refresh code</button>
    </div>
  </section>

  <section class="card" aria-label="Remote control">
    <h2>Remote Control</h2>
    <label class="switch">
      <input type="checkbox" id="allow-remote" data-action="toggle_remote" ${allowChecked}>
      <span>Allow Remote Control</span>
      <span class="badge ${status.allowRemote ? "ok" : "warn"} ${allowOff}">${status.allowRemote ? "on" : "off"}</span>
    </label>
    <p class="muted small">When off, guests cannot connect even with a valid assist code.</p>
  </section>

  <div class="grid">
    <section class="card" aria-label="Service status">
      <h2>Service Status</h2>
      <div class="kv"><span class="muted">Status</span><span class="badge ${servicePill}">${escapeHtml(serviceLabel)}</span></div>
      <div class="kv"><span class="muted">Manager</span><span>${escapeHtml(status.serviceManager || "standalone")}</span></div>
      <div class="kv"><span class="muted">Uptime</span><span data-uptime>${escapeHtml(status.uptimeSec ?? 0)}s</span></div>
      <div class="kv"><span class="muted">Locked</span><span>${status.locked ? "yes" : "no"}</span></div>
      <div class="row" style="margin-top:12px">
        <button type="button" class="btn" data-action="check_update">Check for Updates</button>
        <button type="button" class="btn" data-action="restart_service">Restart Service</button>
        ${updateNote}
      </div>
    </section>

    <section class="card" aria-label="Permissions">
      <h2>Permissions</h2>
      <ul id="permissions">${renderPermissions(status.permissions)}</ul>
    </section>
  </div>

  <section class="card" aria-label="Active sessions">
    <h2>Active Sessions</h2>
    <ul id="sessions">${renderSessions(status.sessions)}</ul>
    <div class="row" style="margin-top:12px">
      <button type="button" class="btn danger" data-action="disconnect_all">Disconnect All</button>
      <button type="button" class="btn" data-action="lock_screen">Lock Screen</button>
    </div>
  </section>

  <section class="card" aria-label="Tray actions">
    <h2>Tray Actions</h2>
    <div class="row">
      <button type="button" class="btn" data-action="show_main">Show Main Window</button>
      <button type="button" class="btn" data-action="copy_assist_code">Copy Assist Code</button>
      <button type="button" class="btn" data-action="check_update">Check for Updates</button>
      <button type="button" class="btn danger" data-action="quit">Quit YoYoRemote</button>
    </div>
    <p class="muted small">Tray menu mirrors these actions: Show Main · Toggle Remote · Copy Code · Lock · Disconnect All · Update · Restart · Quit.</p>
  </section>
</main>
<div id="toast" role="status" aria-live="polite"></div>
<script>
(function(){
  var token = ${JSON.stringify(options.csrfToken)};
  function toast(msg){var t=document.getElementById('toast');t.textContent=msg;t.classList.add('show');setTimeout(function(){t.classList.remove('show')},2200);}
  async function act(action, extra){
    var body = {action: action};
    if(extra) for(var k in extra) body[k]=extra[k];
    var res = await fetch('/api/tray/action', {method:'POST', headers:{'Content-Type':'application/json','X-YoYo-Tray-Token':token}, body: JSON.stringify(body)});
    var data = await res.json().catch(function(){return {};});
    if(!res.ok) throw new Error(data.error || ('HTTP '+res.status));
    return data;
  }
  async function copyText(text){
    try{ await navigator.clipboard.writeText(text); return true; }
    catch(e){
      var ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select();
      var ok=document.execCommand('copy'); ta.remove(); return ok;
    }
  }
  document.addEventListener('click', async function(ev){
    var btn = ev.target.closest('[data-action]');
    if(!btn) return;
    var action = btn.getAttribute('data-action');
    try{
      if(action==='copy_assist_code'){
        var code = document.getElementById('assist-code').getAttribute('data-code') || '';
        await act('copy_assist_code');
        var ok = await copyText(code);
        toast(ok ? 'Assist code copied' : 'Copy failed');
        return;
      }
      if(action==='refresh_assist_code'){
        var data2 = await act('copy_assist_code', {refresh:true});
        if(data2.assistCode){
          var el=document.getElementById('assist-code');
          el.textContent=data2.assistCodeFormatted||data2.assistCode;
          el.setAttribute('data-code', data2.assistCode);
        }
        toast('Assist code refreshed');
        return;
      }
      if(action==='disconnect_session'){
        await act('disconnect_all', {sessionId: btn.getAttribute('data-session-id')});
        btn.closest('li').remove();
        toast('Session disconnected');
        return;
      }
      if(action==='toggle_remote'){ return; }
      await act(action);
      if(action==='lock_screen') toast('Screen locked');
      else if(action==='disconnect_all'){ document.getElementById('sessions').innerHTML='<li class="session empty"><span class="muted">No active sessions</span></li>'; toast('All sessions disconnected'); }
      else if(action==='check_update') toast('Update check complete');
      else if(action==='restart_service') toast('Service restarting');
      else if(action==='quit') toast('Quitting…');
      else if(action==='show_main') toast('Main window shown');
    }catch(err){ toast('Error: '+err.message); }
  });
  document.getElementById('allow-remote').addEventListener('change', async function(ev){
    try{ await act('toggle_remote', {allowRemote: ev.target.checked}); toast(ev.target.checked ? 'Remote control on' : 'Remote control off'); }
    catch(err){ ev.target.checked=!ev.target.checked; toast('Error: '+err.message); }
  });
})();
</script>
</body>
</html>
`;
}

export function formatAssistCode(code: string): string {
  const digits = String(code || "").replace(/\D/g, "");
  if (digits.length !== 9) return digits;
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6, 9)}`;
}
