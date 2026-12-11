'use strict';
const http = require('node:http');
const express = require('express');
const { load } = require('./src/config');
const { createApp } = require('./src/app');

const cfg = load();
const app = createApp(cfg);
const expressApp = express();

expressApp.disable('x-powered-by');
expressApp.use((req, res) => app.handler(req, res));

if (require.main === module) {
  const server = http.createServer(expressApp);

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 15_000;

  server.listen(cfg.port, cfg.host, () => {
    console.log(JSON.stringify({ level: 'info', msg: `${cfg.brand} listening`, port: cfg.port, baseUrl: cfg.baseUrl, env: cfg.env }));
  });

  function shutdown(signal) {
    console.log(JSON.stringify({ level: 'info', msg: `${signal} received, shutting down` }));
    server.close(() => { app.close(); process.exit(0); });
    setTimeout(() => { app.close(); process.exit(1); }, 10_000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = expressApp;
