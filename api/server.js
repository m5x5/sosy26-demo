'use strict';

const { AppRunner } = require('@solid/community-server');
const path = require('path');
const fs = require('fs');
const http = require('http');

const CSS_PORT = 1526;
const CSS_BASE = `http://localhost:${CSS_PORT}/`;

let startupPromise = null;

function copyDir(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function ensureStarted() {
  if (!startupPromise) {
    startupPromise = (async () => {
      const tmpData = '/tmp/solid-data';
      if (!fs.existsSync(path.join(tmpData, 'alice'))) {
        const srcData = path.join(__dirname, '..', 'solid-server', 'data');
        copyDir(srcData, tmpData);
      }

      const cssPackage = path.dirname(
        require.resolve('@solid/community-server/package.json')
      );

      const runner = new AppRunner();
      await runner.run(
        { mainModulePath: cssPackage, typeChecking: false },
        [
          '--port', String(CSS_PORT),
          '--baseUrl', CSS_BASE,
          '--config', '@css:config/file.json',
          '--rootFilePath', tmpData,
          '--loggingLevel', 'warn',
        ]
      );

      // Give CSS a moment to be fully ready
      await new Promise(r => setTimeout(r, 1000));
    })();
  }
  return startupPromise;
}

function getPublicBase(req) {
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}/`;
  return `http://${req.headers.host}/`;
}

const CSS_BASE_ESCAPED = CSS_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function rewriteUrls(str, publicBase) {
  return str.replace(new RegExp(CSS_BASE_ESCAPED, 'g'), publicBase);
}

const TEXT_TYPES = ['text/', 'json', 'turtle', 'n-quads', 'ld+json', 'sparql', 'xml', 'trig'];

module.exports = async function handler(req, res) {
  try {
    await ensureStarted();
  } catch (err) {
    console.error('CSS startup failed:', err);
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Service unavailable — startup failed. Please retry in a moment.');
    return;
  }

  const publicBase = getPublicBase(req);

  const proxyOpts = {
    hostname: 'localhost',
    port: CSS_PORT,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: `localhost:${CSS_PORT}` },
  };

  const proxyReq = http.request(proxyOpts, proxyRes => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (typeof v === 'string') {
        outHeaders[k] = rewriteUrls(v, publicBase);
      } else if (Array.isArray(v)) {
        outHeaders[k] = v.map(s => rewriteUrls(s, publicBase));
      } else {
        outHeaders[k] = v;
      }
    }

    const contentType = (proxyRes.headers['content-type'] || '').toLowerCase();
    const isText = TEXT_TYPES.some(t => contentType.includes(t));

    if (isText) {
      delete outHeaders['content-length'];
      res.writeHead(proxyRes.statusCode, outHeaders);
      const chunks = [];
      proxyRes.on('data', chunk => chunks.push(chunk));
      proxyRes.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.end(rewriteUrls(body, publicBase));
      });
    } else {
      res.writeHead(proxyRes.statusCode, outHeaders);
      proxyRes.pipe(res, { end: true });
    }
  });

  proxyReq.on('error', err => {
    console.error('Proxy error:', err);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    }
  });

  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    req.pipe(proxyReq, { end: true });
  } else {
    proxyReq.end();
  }
};
