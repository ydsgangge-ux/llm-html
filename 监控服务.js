const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DEFAULT_UP = process.env.UP || 'http://127.0.0.1:8080';
const PORT = Number(process.env.PORT || 8013);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Max-Age': '600'
};
const PAGES = { '/': '模型监控.html', '/index.html': '模型监控.html' };
const PROXY_PATHS = new Set(['/metrics', '/health', '/props', '/v1/models', '/api/tags']);

function upstreamFrom(u) {
  const raw = u.searchParams.get('up') || DEFAULT_UP;
  try {
    const x = new URL(raw);
    if (!/^https?:$/.test(x.protocol)) throw new Error('unsupported protocol');
    return x;
  } catch (e) {
    return new URL(DEFAULT_UP);
  }
}

function targetUrl(up, u) {
  const prefix = up.pathname.replace(/\/+$/, '');
  let p = u.pathname;
  const q = new URLSearchParams(u.searchParams);
  q.delete('up');
  if (prefix && prefix !== '/' && p.startsWith(prefix)) p = p.slice(prefix.length) || '/';
  else if (prefix && prefix !== '/') p = prefix + p;
  return new URL(p + (q.toString() ? '?' + q.toString() : ''), up.origin);
}

function sendPage(res, name) {
  fs.readFile(path.join(__dirname, name), (e, buf) => {
    if (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('读取页面失败：' + e.message);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function proxy(req, res, u) {
  const up = upstreamFrom(u);
  const target = targetUrl(up, u);
  const mod = target.protocol === 'https:' ? https : http;
  const pr = mod.request(target, {
    method: 'GET',
    headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.8' }
  }, ur => {
    if (res.headersSent) return ur.resume();
    const type = ur.headers['content-type'] || 'text/plain; charset=utf-8';
    res.writeHead(ur.statusCode || 502, Object.assign({
      'Content-Type': type,
      'Cache-Control': 'no-store'
    }, CORS));
    ur.pipe(res);
  });
  pr.setTimeout(4000, () => pr.destroy(new Error('上游超时')));
  pr.on('error', e => {
    if (res.headersSent) return res.end();
    res.writeHead(502, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS));
    res.end(JSON.stringify({ error: '代理连不上 ' + target.href + '：' + e.message }));
  });
  pr.end();
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

  if (PROXY_PATHS.has(u.pathname)) return proxy(req, res, u);

  if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (PAGES[u.pathname]) return sendPage(res, PAGES[u.pathname]);

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log('端口 ' + PORT + ' 已被占用——监控服务可能已在运行，直接打开 http://127.0.0.1:' + PORT + '/ 即可。');
    openBrowser();
  } else {
    console.log('启动失败：' + e.message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('监控服务已启动：http://127.0.0.1:' + PORT + '/');
  console.log('默认引擎：' + DEFAULT_UP + '（页面可自动识别本机其他模型服务）');
  console.log('保持这个窗口开着；关闭窗口或按 Ctrl+C 停止。');
  openBrowser();
});

function openBrowser() {
  if (process.platform !== 'win32' || process.env.NO_OPEN) return;
  require('child_process').exec('start "" "http://127.0.0.1:' + PORT + '/"');
}
