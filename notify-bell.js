/* CoRadix notification bell: shows whether notifications work on THIS device and lets you send a test.
   Works on admin.html, dashboard.html and chat.html. Needs the Firebase scripts + firebase-config.js already loaded. */
(function () {
  const REGION = 'asia-south2';
  let btn, badge, panel, uid = null, isAdmin = false, devices = null;

  function el(tag, css, text) { const e = document.createElement(tag); if (css) e.style.cssText = css; if (text != null) e.textContent = text; return e; }

  function build() {
    const logout = document.getElementById('logoutBtn'); if (!logout || btn) return;
    const wrap = el('span', 'position:relative;display:inline-block;margin-right:.5rem;');
    btn = el('button', 'position:relative;background:var(--card,#fff);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:.4rem .6rem;font-size:1rem;cursor:pointer;line-height:1;', '🔔');
    btn.type = 'button'; btn.title = 'Notification status'; btn.setAttribute('aria-label', 'Notification status');
    badge = el('span', 'position:absolute;top:-4px;right:-4px;width:11px;height:11px;border-radius:50%;background:#9ca3af;border:2px solid #fff;');
    btn.appendChild(badge);
    panel = el('div', 'display:none;position:absolute;right:0;top:calc(100% + 8px);z-index:9999;width:min(320px,86vw);background:var(--card,#fff);color:var(--ink,#111827);border:1px solid var(--border,#e5e7eb);border-radius:12px;padding:.9rem 1rem;box-shadow:0 10px 30px rgba(0,0,0,.18);font-size:.82rem;line-height:1.5;text-align:left;');
    wrap.append(btn, panel);
    logout.parentNode.insertBefore(wrap, logout);
    btn.onclick = e => { e.stopPropagation(); const open = panel.style.display === 'none'; panel.style.display = open ? 'block' : 'none'; if (open) refresh(); };
    document.addEventListener('click', e => { if (!wrap.contains(e.target)) panel.style.display = 'none'; });
  }

  async function swReg() {
    try { return ('serviceWorker' in navigator) ? (await navigator.serviceWorker.getRegistration()) : null; } catch (e) { return null; }
  }

  async function countDevices() {
    try {
      const db = firebase.firestore();
      isAdmin = (await db.collection('admins').doc(uid).get()).exists;
      const snap = await db.collection(isAdmin ? 'admins' : 'students').doc(uid).collection('devices').get();
      devices = snap.size;
    } catch (e) { devices = null; }
  }

  function state(perm, reg) {
    const cp = window.coradixPush;
    if (cp && cp.isIOS && !cp.standalone) return { c: '#dc2626', t: 'iPhone: this is not opened from the Home Screen.', tip: 'Tap Share → Add to Home Screen, then open CoRadix from that icon. iPhone only allows notifications there.' };
    if (perm === 'unsupported') return { c: '#dc2626', t: 'This browser cannot show notifications.', tip: 'On iPhone: open the site in Safari, tap Share → Add to Home Screen, then open it from the home-screen icon. On Android use Chrome.' };
    if (perm === 'denied') return { c: '#dc2626', t: 'Notifications are BLOCKED on this device.', tip: 'Open the browser/site settings for this website and set Notifications to Allow, then tap Re-check.' };
    if (perm === 'default') return { c: '#d97706', t: 'Notifications are not turned on yet.', tip: 'Tap "Turn on" (or allow the permission pop-up) to start receiving them.' };
    if (cp && !cp.token()) return { c: '#d97706', t: 'Allowed, but this phone is not registered yet.', tip: 'Wait a few seconds and tap Re-check. If it stays like this, log out and log in again.' };
    if (devices === 0) return { c: '#d97706', t: 'Allowed here, but no device is registered for this account.', tip: 'Reload the page once and allow the pop-up. If it stays 0, the service worker may not be registered.' };
    return { c: '#16a34a', t: 'Notifications are ON for this device.', tip: reg ? '' : 'Permission is granted but no service worker was found on this page; reload once.' };
  }

  async function refresh() {
    if (!btn) return;
    panel.textContent = '';
    panel.appendChild(el('div', 'color:var(--muted,#6b7280);', 'Checking…'));
    const perm = ('Notification' in window) ? Notification.permission : 'unsupported';
    const reg = await swReg();
    if (uid) await countDevices();
    const st = state(perm, reg);
    badge.style.background = st.c;
    panel.textContent = '';
    panel.appendChild(el('div', 'font-weight:700;margin-bottom:.4rem;', st.t));
    const row = (k, v) => { const r = el('div', 'display:flex;justify-content:space-between;gap:.6rem;'); r.append(el('span', 'color:var(--muted,#6b7280);', k), el('b', '', v)); panel.appendChild(r); };
    row('Permission', { granted: 'Allowed', denied: 'Blocked', default: 'Not asked', unsupported: 'Unsupported' }[perm]);
    row('Service worker', reg ? 'Active' : 'Not found');
    if (window.coradixPush) row('This device', window.coradixPush.token() ? 'Registered' : 'Not registered');
    row('Devices on your account', devices == null ? 'unknown' : String(devices));
    if (st.tip) panel.appendChild(el('div', 'margin:.5rem 0;color:#92400e;background:#fffbeb;border-radius:8px;padding:.4rem .6rem;', st.tip));
    const out = el('div', 'margin-top:.5rem;min-height:1.2em;');
    const mk = (t, fn) => { const b = el('button', 'margin:.3rem .3rem 0 0;border:1px solid var(--border,#e5e7eb);background:var(--card,#fff);color:inherit;border-radius:8px;padding:.35rem .6rem;font-size:.78rem;font-weight:600;cursor:pointer;', t); b.type = 'button'; b.onclick = () => fn(b); panel.appendChild(b); return b; };
    if (perm === 'default') mk('Turn on', async () => { try { if (window.coradixPush && window.coradixPush.enable) await window.coradixPush.enable(); else await Notification.requestPermission(); } catch (e) {} refresh(); });
    if (perm === 'granted') {
      mk('📱 Test on this device', async () => {
        try {
          const r = await swReg();
          if (r) await r.showNotification('CoRadix test', { body: 'This device can show notifications ✅', tag: 'coradix-test' });
          else new Notification('CoRadix test', { body: 'This device can show notifications ✅' });
          out.textContent = 'Sent. If you saw a banner, the device can display notifications.'; out.style.color = '#166534';
        } catch (e) { out.textContent = 'The device refused to show it: ' + (e.message || e); out.style.color = '#b91c1c'; }
      });
      mk('📡 Send real push', async b => {
        b.disabled = true; out.style.color = 'inherit'; out.textContent = 'Sending through the server…';
        try {
          const r = await firebase.app().functions(REGION).httpsCallable('sendTestPush')({});
          const d = r.data || {};
          if (!d.devices) { out.textContent = 'No device is registered for your account, so nothing was sent.'; out.style.color = '#b45309'; }
          else { out.textContent = 'Sent to ' + d.sent + ' of ' + d.devices + ' device(s)' + (d.failed ? ' (' + d.failed + ' failed and were removed)' : '') + '. A banner should appear in a few seconds.'; out.style.color = d.sent ? '#166534' : '#b91c1c'; }
        } catch (e) { out.textContent = 'Could not send: ' + (e.message || e); out.style.color = '#b91c1c'; }
        b.disabled = false; refresh_devices_only();
      });
    }
    mk('↻ Re-check', refresh);
    panel.appendChild(out);
  }
  async function refresh_devices_only() { if (uid) { await countDevices(); } }

  function start() {
    build();
    let tries = 0;
    (function wait() {
      if (window.firebase && firebase.apps && firebase.apps.length) {
        firebase.auth().onAuthStateChanged(async u => {
          uid = u ? u.uid : null;
          if (uid) { await countDevices(); const perm = ('Notification' in window) ? Notification.permission : 'unsupported'; badge && (badge.style.background = state(perm, true).c); }
        });
      } else if (tries++ < 50) setTimeout(wait, 200);
    })();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
