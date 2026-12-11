'use strict';
(() => {
  const panel = document.getElementById('panel');
  const title = document.getElementById('title');
  const code = location.pathname.split('/').filter(Boolean)[0];
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  (async () => {
    try {
      const res = await fetch(`/api/peek/${encodeURIComponent(code)}`);
      const d = await res.json();
      panel.replaceChildren();
      if (!res.ok) { title.textContent = 'Link not found'; panel.append(el('p', 'muted', 'This short link doesn’t exist or has been deleted.')); return; }

      title.textContent = d.status === 'active' ? 'You’re about to visit' : 'This link has vanished';
      panel.append(el('p', 'h', 'Destination'), el('p', 'dest', d.host), el('p', 'full', d.url));

      const chips = el('div', 'chips');
      const chip = (cls, t) => chips.append(el('span', `chip ${cls}`, t));
      chip(d.status === 'active' ? 'ok' : 'bad', d.status === 'active' ? 'Active' : d.status === 'expired' ? 'Expired' : 'Click limit reached');
      if (d.expiresAt) chip('warn', `${d.status === 'expired' ? 'Expired' : 'Expires'} ${when(d.expiresAt)}`);
      if (d.clicksLeft != null) chip('warn', `${d.clicksLeft} click${d.clicksLeft === 1 ? '' : 's'} left`);
      chip('', `Created ${when(d.createdAt)}`);
      panel.append(chips);

      d.warnings.forEach((w) => panel.append(el('div', 'warnbox', `⚠ ${w} Only continue if you trust the sender.`)));

      const actions = el('div', 'actions');
      if (d.status === 'active') {
        const go = el('a', 'btn', 'Continue to site'); go.href = `/${d.code}`; go.rel = 'noopener'; actions.append(go);
        panel.append(el('p', 'note', 'Continuing counts as one visit toward any click limit.'));
      }
      const back = el('a', 'btn btn-ghost', 'Go to home'); back.href = '/'; actions.append(back);
      panel.append(actions);
    } catch {
      panel.replaceChildren(el('p', 'muted', 'Couldn’t load the preview. Please try again.'));
    }
  })();
})();
