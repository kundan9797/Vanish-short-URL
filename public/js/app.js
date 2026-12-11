'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'vanish.links.v1';
  const MAX_SAVED = 25;

  // ── tiny helpers ──
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    kids.flat().forEach((c) => c != null && n.append(c));
    return n;
  };
  const toast = (msg) => { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 1800); };
  const load = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; } };
  const save = (list) => { try { localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_SAVED))); } catch { /* storage unavailable */ } };
  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
    catch { toast('Press Ctrl/⌘+C to copy'); }
  };
  const fmtDuration = (ms) => {
    if (ms <= 0) return 'now';
    const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return `${d}d ${h}h`; if (h) return `${h}h ${m}m`; if (m) return `${m}m ${s % 60}s`; return `${s}s`;
  };
  const api = async (path, opts = {}) => {
    const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
    return data;
  };

  // ── chips ──
  function chipsFor(link) {
    const out = [];
    if (link.status === 'expired') out.push(el('span', { class: 'chip bad', text: 'Expired' }));
    else if (link.status === 'exhausted') out.push(el('span', { class: 'chip bad', text: 'Click limit reached' }));
    else out.push(el('span', { class: 'chip ok', text: 'Active' }));
    if (link.expiresAt && link.status === 'active') {
      const c = el('span', { class: 'chip warn', 'data-expires': link.expiresAt, text: `Vanishes in ${fmtDuration(link.expiresAt - Date.now())}` });
      out.push(c);
    }
    if (link.maxClicks) out.push(el('span', { class: 'chip warn', text: `${link.clicksLeft ?? link.maxClicks} of ${link.maxClicks} clicks left` }));
    if (!link.expiresAt && !link.maxClicks) out.push(el('span', { class: 'chip', text: 'No expiry' }));
    return out;
  }
  setInterval(() => {
    document.querySelectorAll('[data-expires]').forEach((c) => {
      const left = Number(c.dataset.expires) - Date.now();
      c.textContent = left > 0 ? `Vanishes in ${fmtDuration(left)}` : 'Expired';
    });
  }, 1000);

  // ── create ──
  const form = $('form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('error'); err.textContent = '';
    const btn = $('submit'); btn.disabled = true; btn.textContent = 'Shortening…';
    try {
      let url = $('url').value.trim();
      if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`; // forgive a missing scheme
      const link = await api('/api/links', { method: 'POST', body: JSON.stringify({
        url, alias: $('alias').value.trim() || undefined,
        expiresIn: $('expiry').value || undefined, maxClicks: $('max').value || undefined,
      }) });
      const list = load(); list.unshift({ code: link.code, shortUrl: link.shortUrl, url: link.url, manageKey: link.manageKey, createdAt: link.createdAt, expiresAt: link.expiresAt, maxClicks: link.maxClicks });
      save(list);
      showResult(link); renderMine();
      form.reset();
    } catch (ex) { err.textContent = ex.message; }
    finally { btn.disabled = false; btn.textContent = 'Shorten'; }
  });

  function showResult(link) {
    const a = $('r-short'); a.href = link.shortUrl; a.textContent = link.shortUrl.replace(/^https?:\/\//, '');
    $('r-copy').onclick = () => copy(link.shortUrl);
    $('r-peek').href = `/${link.code}/peek`;
    const chips = $('r-chips'); chips.replaceChildren(...chipsFor(link));
    $('result').hidden = false;
    $('result').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // ── your links ──
  const hbars = (title, rows) => {
    const max = Math.max(1, ...rows.map((r) => r.count));
    const box = el('div', {}, el('p', { class: 'h', text: title }));
    if (!rows.length) box.append(el('p', { class: 'muted small', text: 'No data yet' }));
    rows.forEach((r) => {
      const fill = el('i'); fill.style.width = `${Math.round((r.count / max) * 100)}%`;
      box.append(el('div', { class: 'hbar' }, el('div', { class: 't' }, el('span', { text: r.name }), el('b', { text: String(r.count) })), el('div', { class: 'tr' }, fill)));
    });
    return box;
  };

  function renderStats(body, s) {
    body.replaceChildren();
    const max = Math.max(1, ...s.history.map((d) => d.clicks));
    const bars = el('div', { class: 'bars', role: 'img', 'aria-label': `Clicks over the last ${s.history.length} days` });
    s.history.forEach((d) => {
      const b = el('div', { class: d.clicks ? '' : 'zero', title: `${d.date}: ${d.clicks}` });
      b.style.height = `${Math.max(3, Math.round((d.clicks / max) * 100))}%`;
      bars.append(b);
    });
    const first = s.history[0].date.slice(5), last = s.history[s.history.length - 1].date.slice(5);
    body.append(
      el('div', {}, el('p', { class: 'h', text: `Clicks · last ${s.history.length} days · total ${s.clicks}` }), bars, el('div', { class: 'axis' }, el('span', { text: first }), el('span', { text: last }))),
      el('div', {}, hbars('Browsers', s.browsers), hbars('Devices', s.devices)),
      hbars('Referrers', s.referrers),
    );
  }

  async function renderMine() {
    const list = load(); const box = $('mine-list');
    $('mine').hidden = list.length === 0;
    box.replaceChildren();
    for (const item of list) {
      const body = el('div', { class: 'link-body', hidden: '' });
      const chips = el('div', { class: 'chips' });
      const stats = el('button', { class: 'btn btn-small btn-ghost', type: 'button', text: 'Stats' });
      const del = el('button', { class: 'btn btn-small btn-danger', type: 'button', text: 'Delete' });
      const row = el('article', { class: 'link-row' },
        el('div', { class: 'link-head' },
          el('div', {},
            el('a', { class: 's', href: item.shortUrl, rel: 'noopener', target: '_blank', text: item.shortUrl.replace(/^https?:\/\//, '') }),
            el('div', { class: 'd', text: item.url, title: item.url }), chips),
          el('div', { class: 'link-actions' },
            el('button', { class: 'btn btn-small btn-ghost', type: 'button', text: 'Copy', onclick: () => copy(item.shortUrl) }),
            el('a', { class: 'btn btn-small btn-ghost', href: `/${item.code}/peek`, text: 'Peek' }), stats, del)),
        body);
      box.append(row);

      const refresh = async () => {
        try {
          const s = await api(`/api/links/${encodeURIComponent(item.code)}`, { headers: { 'X-Manage-Key': item.manageKey } });
          chips.replaceChildren(...chipsFor(s));
          if (!body.hidden) renderStats(body, s);
          return s;
        } catch (ex) {
          if (ex.status === 404) { chips.replaceChildren(el('span', { class: 'chip bad', text: 'Link no longer exists' })); stats.disabled = true; }
        }
      };
      stats.onclick = async () => { body.hidden = !body.hidden; if (!body.hidden) await refresh(); };
      del.onclick = async () => {
        if (!confirm(`Delete ${item.shortUrl}? It will stop working immediately.`)) return;
        try { await api(`/api/links/${encodeURIComponent(item.code)}`, { method: 'DELETE', headers: { 'X-Manage-Key': item.manageKey } }); }
        catch (ex) { if (ex.status !== 404) { toast(ex.message); return; } }
        save(load().filter((l) => l.code !== item.code)); renderMine(); toast('Link deleted');
      };
      refresh();
    }
  }

  // ── live engine metrics ──
  const fmt = (n) => new Intl.NumberFormat().format(n);
  async function metrics() {
    try {
      const m = await api('/api/metrics');
      $('m-created').textContent = fmt(m.totalCreated); $('m-active').textContent = fmt(m.active); $('m-clicks').textContent = fmt(m.totalClicks);
      $('m-hit').textContent = m.cache.hits + m.cache.misses ? `${Math.round(m.cache.hitRatio * 100)}%` : '—';
    } catch { /* non-critical */ }
  }
  metrics(); setInterval(metrics, 15000);
  renderMine();
})();
