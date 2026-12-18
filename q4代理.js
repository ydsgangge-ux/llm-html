/**
 * 本机小代理 + 静态页服务
 * 页面：http://127.0.0.1:8011/
 * 接口：http://127.0.0.1:8011/v1  ->  上游（默认本机 llama-server 8080）
 *
 * 用途：
 *  1. 把网页和 /v1 放在同一个源上，彻底避开浏览器的跨域/本地网络拦截；
 *  2. 需要时也可以把上游指到局域网入口，例如：
 *     set UP=http://192.168.1.216:8010 && node q4代理.js
 *
 * 用法：node q4代理.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const UP_ARG = process.argv.find((a) => a.startsWith('--up='));
const UP = new URL(UP_ARG ? UP_ARG.slice(5) : (process.env.UP || 'http://127.0.0.1:8080'));
const PORT = Number(process.env.PORT || 8011);
const ROOT = __dirname;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600'
};
const DROP = new Set(['host', 'origin', 'referer', 'connection']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400);
    return res.end('bad url');
  }
  if (pathname === '/') pathname = '/本地大模型工作台.html';

  const file = path.join(ROOT, pathname);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

http.createServer((req, res) => {
  if (!req.url.startsWith('/v1')) return serveStatic(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!DROP.has(k)) headers[k] = v;
  }
  const up = http.request(
    { host: UP.hostname, port: UP.port || 80, path: req.url, method: req.method, headers },
    (ur) => {
      const h = Object.assign({}, ur.headers, CORS);
      res.writeHead(ur.statusCode, h);
      ur.pipe(res);
    }
  );
  up.on('error', (e) => {
    res.writeHead(502, Object.assign({ 'Content-Type': 'application/json' }, CORS));
    res.end(JSON.stringify({ error: { message: '代理连不上上游 ' + UP.host + '：' + e.message } }));
  });
  req.pipe(up);
}).listen(PORT, '127.0.0.1', () => {
  console.log('网页：http://127.0.0.1:' + PORT + '/');
  console.log('接口：http://127.0.0.1:' + PORT + '/v1  ->  ' + UP.href);
});
