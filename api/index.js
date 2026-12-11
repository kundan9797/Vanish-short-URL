'use strict';
const { load } = require('../src/config');
const { createApp } = require('../src/app');

const cfg = load();
const app = createApp(cfg);

module.exports = async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const vpath = u.searchParams.get('__vpath');
  if (vpath !== null) {
    u.searchParams.delete('__vpath');
    const qs = u.searchParams.toString();
    const normalized = vpath.replace(/^\/+/, '/') || '/';
    req.url = normalized + (qs ? `?${qs}` : '');
  }
  return app.handler(req, res);
};
