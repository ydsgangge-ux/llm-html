/**
 * 本机小代理（网关）：浏览器 → 127.0.0.1:8011 → 局域网模型入口
 * ---------------------------------------------------------------------------
 * 做法沿用 E:\AI\GUIKE 里验证过的写法，并补上“上游可手动配置”：
 *   1. 浏览器打开 http://127.0.0.1:8011/ 就是工作台，接口地址填 http://127.0.0.1:8011/v1 ；
 *   2. 代理把 /v1/* 原样转发到上游（默认 http://192.168.1.216:8010 ），
 *      去掉 Origin / Referer（8010 公共入口见到 Origin 会 403），补上跨域头；
 *   3. 上游（8010）不认 chunked 请求体：先把请求体收完，再带上明确的 Content-Length 发出去；
 *   4. 上游地址 / Key / 模型 每人不同 → 打开 http://127.0.0.1:8011/setup 手填，存到 网关配置.json；
 *      也可以用环境变量 UP 或 --up= 指定（兼容旧用法）。
 *
 * 用法：node q4代理.js            （默认 127.0.0.1:8011）
 *       node q4代理.js --port=8012
 *       set UP=http://192.168.1.216:8010 && node q4代理.js
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || arg('port') || 8011);
const CONFIG_FILE = path.join(ROOT, '网关配置.json');
const DEFAULT_UP = 'http://192.168.1.216:8010';
const WORKBENCH = '本地大模型工作台.html';
const SETUP_PAGE = '网关设置.html';
const AUTO_OPEN = process.env.NO_OPEN !== '1' && !process.argv.includes('--no-open');
const INSECURE = process.env.GW_INSECURE === '1';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Max-Age': '600',
  'Access-Control-Allow-Private-Network': 'true'
};
// 和 GUIKE 一样：host / origin / referer / connection 一律不往上送
const DROP = new Set([
  'host', 'origin', 'referer', 'connection', 'keep-alive', 'proxy-connection',
  'content-length', 'transfer-encoding', 'expect', 'upgrade', 'te', 'trailer'
]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

function arg(name) {
  const p = process.argv.find((a) => a.startsWith('--' + name + '='));
  return p ? p.slice(name.length + 3) : '';
}

/* ------------------------------ 配置 ------------------------------ */

function readConfig() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
  const envUp = process.env.UP || arg('up');
  const cfg = {
    upstream: String(j.upstream || envUp || DEFAULT_UP).trim(),
    apiKey: String(j.apiKey || '').trim(),
    model: String(j.model || '').trim()
  };
  cfg.configured = !!(j.upstream || envUp);
  return cfg;
}

function writeConfig(c) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    upstream: String(c.upstream || '').trim(),
    apiKey: String(c.apiKey || '').trim(),
    model: String(c.model || '').trim()
  }, null, 2), 'utf8');
}

function normalizeUpstream(s) {
  let v = String(s || '').trim().replace(/\s+/g, '');
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
  return v.replace(/\/+$/, '');
}

/* ------------------------------ 工具 ------------------------------ */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  }, CORS));
  res.end(body);
}

function readBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 把浏览器请求路径映射到上游地址：
 *  上游 http://x:8010        + /v1/chat/completions → http://x:8010/v1/chat/completions
 *  上游 http://x:8080/v1     + /v1/chat/completions → http://x:8080/v1/chat/completions（不重复 /v1）
 *  上游 http://x:8080/v1     + /models             → http://x:8080/v1/models              （自动补 /v1）
 */
function targetFor(upRaw, reqUrl) {
  const up = new URL(upRaw);
  const base = up.pathname.replace(/\/+$/, '');
  const p = reqUrl || '/';
  const qi = p.indexOf('?');
  const pn = qi >= 0 ? p.slice(0, qi) : p;
  const qs = qi >= 0 ? p.slice(qi) : '';
  let out;
  if (!base || base === '/') out = pn + qs;
  else if (pn === base || pn.startsWith(base + '/')) out = pn + qs;
  else out = base + pn + qs;
  return new URL(out, up.origin);
}

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

/* ------------------------------ 转发核心 ------------------------------ */

function forward(req, res, target) {
  readBody(req).then((body) => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP.has(k)) continue;
      headers[k] = v;
    }
    headers.host = target.host;
    // 上游（8010）不认 chunked，必须显式给长度 —— 与 GUIKE 监控服务.js 里的做法一致
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || body.length) {
      headers['content-length'] = String(body.length);
    }

    const cfg = readConfig();
    if (cfg.apiKey && !headers.authorization) headers.authorization = 'Bearer ' + cfg.apiKey;

    const mod = target.protocol === 'https:' ? https : http;
    const opt = {
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers
    };
    if (target.protocol === 'https:') opt.rejectUnauthorized = !INSECURE;

    let connected = false;
    const pr = mod.request(opt, (ur) => {
      connected = true;
      clearTimeout(guard);
      const h = Object.assign({}, ur.headers, CORS);
      res.writeHead(ur.statusCode || 502, h);
      ur.pipe(res);
      ur.on('error', () => res.destroy());
    });
    // 只守 TCP 连不上的情况；连上以后模型想多久都行（不设响应超时）
    const guard = setTimeout(() => {
      if (!connected) pr.destroy(Object.assign(new Error('连接上游超时（10 秒）'), { code: 'ETIMEDOUT' }));
    }, 10000);
    pr.on('socket', (sock) => {
      const done = () => { if (!connected) clearTimeout(guard); };
      if (!sock.connecting) done();
      else { sock.once('connect', done); sock.once('secureConnect', done); }
    });

    pr.on('error', (e) => {
      clearTimeout(guard);
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, 502, {
        error: {
          message: '代理连不上上游 ' + target.origin + '：' + (e.code === 'ECONNREFUSED'
            ? '目标端口没有服务在监听'
            : e.code === 'ENOTFOUND'
              ? '域名解析失败'
              : e.code === 'EHOSTUNREACH'
                ? '网络不可达（是否在同一局域网）'
                : e.message)
        }
      });
    });
    req.on('aborted', () => pr.destroy());
    pr.end(body);
  }).catch((e) => {
    if (!res.headersSent) sendJson(res, 413, { error: { message: String(e.message || e) } });
  });
}

/* ------------------------------ 连通性测试 ------------------------------ */

function probe(url, key) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const headers = { accept: 'application/json, text/plain;q=0.9, */*;q=0.8' };
    if (key) headers.authorization = 'Bearer ' + key;
    const rq = mod.request({
      method: 'GET', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, headers, rejectUnauthorized: !INSECURE
    }, (r) => {
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { if (buf.length < 300000) buf += c; });
      r.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) {}
        resolve({ status: r.statusCode || 0, json, text: buf.slice(0, 300) });
      });
    });
    rq.setTimeout(6000, () => rq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    rq.on('error', reject);
    rq.end();
  });
}

function pickModels(j) {
  if (!j) return [];
  const src = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  return [...new Set(src.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name || m.model))).filter(Boolean).map(String))];
}

async function probeUpstream(upstream, key) {
  const up = new URL(normalizeUpstream(upstream));
  const base = up.pathname.replace(/\/+$/, '');
  const cands = [];
  const add = (p) => { const u = up.origin + p; if (!cands.includes(u)) cands.push(u); };
  if (base) add(base + '/models'); else add('/v1/models');
  add('/v1/models');
  add('/models');
  add('/api/tags');
  const tried = [];
  const t0 = Date.now();
  for (const u of cands) {
    try {
      const r = await probe(u, key);
      tried.push({ url: u, status: r.status });
      if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, tried, ms: Date.now() - t0, authFail: true };
      if (r.status >= 200 && r.status < 400) {
        const models = pickModels(r.json);
        return { ok: true, status: r.status, url: u, models, tried, ms: Date.now() - t0 };
      }
    } catch (e) {
      tried.push({ url: u, error: e.code || e.message });
    }
  }
  return { ok: false, tried, ms: Date.now() - t0 };
}

/** 同一个 IP 上常见两个入口：8010 公共入口（q4_ 开头的 Key）、8080 个人入口（sk- 开头的 Key）。
 *  给的地址 Key 对不上时，自动试一下另一个端口，告诉用户该用哪个。 */
function siblingUpstreams(upstream) {
  const out = [];
  try {
    const u = new URL(normalizeUpstream(upstream));
    const port = u.port || '80';
    const other = port === '8010' ? '8080' : port === '8080' ? '8010' : '';
    if (other) {
      u.port = other;
      out.push(normalizeUpstream(u.origin + u.pathname));
    }
  } catch (e) {}
  return out;
}

async function handleTest(req, res) {
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch (e) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }

  const upstream = normalizeUpstream(body.upstream || readConfig().upstream);
  if (!upstream) return sendJson(res, 400, { ok: false, error: '请先填写接口地址，例如 http://192.168.1.216:8010' });
  let u;
  try { u = new URL(upstream); if (!/^https?:$/.test(u.protocol)) throw new Error('bad protocol'); }
  catch (e) { return sendJson(res, 400, { ok: false, error: '接口地址格式不对：' + upstream }); }

  const key = String(body.apiKey || '').trim();
  const r = await probeUpstream(upstream, key);
  if (r.ok) {
    return sendJson(res, 200, {
      ok: true, status: r.status, url: r.url, models: r.models, ms: r.ms,
      upstream,
      warn: r.models.length ? '' : '接口通了，但没读到模型列表，模型名请手动填。'
    });
  }
  if (r.authFail) {
    // Key 被这个入口拒绝：看看另一个入口收不收
    for (const alt of siblingUpstreams(upstream)) {
      const a = await probeUpstream(alt, key);
      if (a.ok) {
        return sendJson(res, 200, {
          ok: true, switched: true, status: a.status, url: a.url, models: a.models, ms: a.ms,
          upstream: alt, original: upstream,
          note: '同一个 Key 在 ' + new URL(alt).host + ' 上可用，已自动改用这个入口。'
        });
      }
    }
    return sendJson(res, 200, {
      ok: false, status: r.status, ms: r.ms,
      error: '地址通了，但 API Key 被拒绝（' + r.status + '）。确认 Key 和入口对得上：q4_ 开头的 Key 配 8010 公共入口，sk- 开头的 Key 配 8080 个人入口。'
    });
  }
  return sendJson(res, 200, {
    ok: false, ms: r.ms,
    error: '连不上 ' + upstream + '。检查：① IP、端口是否写对 ② 是否在同一局域网 ③ 模型服务是否已启动'
  });
}

/* ------------------------------ HTTP 服务 ------------------------------ */

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  // 网关自身接口
  if (u.pathname === '/__gw/ping') {
    return sendJson(res, 200, { ok: true, app: 'llm-gateway', version: '2.1', port: PORT });
  }
  if (u.pathname === '/__gw/config' && req.method === 'GET') {
    const c = readConfig();
    return sendJson(res, 200, {
      configured: c.configured, upstream: c.upstream, model: c.model, apiKey: c.apiKey,
      gateway: 'http://127.0.0.1:' + PORT
    });
  }
  if (u.pathname === '/__gw/config' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
    catch (e) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }
    const upstream = normalizeUpstream(body.upstream);
    if (!upstream) return sendJson(res, 400, { ok: false, error: '接口地址不能为空' });
    try { const x = new URL(upstream); if (!/^https?:$/.test(x.protocol)) throw new Error('x'); }
    catch (e) { return sendJson(res, 400, { ok: false, error: '接口地址格式不对：' + upstream }); }
    try { writeConfig({ upstream, apiKey: body.apiKey, model: body.model }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: '写入 网关配置.json 失败：' + e.message }); }
    console.log('[配置已更新] 上游 ' + upstream + (body.model ? ' · 模型 ' + body.model : ''));
    return sendJson(res, 200, { ok: true, upstream });
  }
  if (u.pathname === '/__gw/test') return handleTest(req, res);

  // 页面
  if (u.pathname === '/setup' || u.pathname === '/配置') return serveFile(res, path.join(ROOT, SETUP_PAGE));
  if (u.pathname === '/') return serveFile(res, path.join(ROOT, WORKBENCH));
  if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  // 项目目录里其它页面（模型监控.html 等）：只放行常见静态后缀，配置 json 不对外
  if (req.method === 'GET' && /\.[a-z0-9]+$/i.test(u.pathname)) {
    let p;
    try { p = decodeURIComponent(u.pathname); } catch (e) { p = ''; }
    const file = path.join(ROOT, p);
    const ext = path.extname(file).toLowerCase();
    if (p && file.startsWith(ROOT + path.sep) && MIME[ext] && !file.endsWith('.json') && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return serveFile(res, file);
    }
  }

  // 其余一律转发给上游（/v1/chat/completions、/v1/models、/health、/metrics …）
  const cfg = readConfig();
  if (!cfg.upstream) return sendJson(res, 502, { error: { message: '还没配置上游地址，打开 http://127.0.0.1:' + PORT + '/setup 填一下' } });
  let target;
  try { target = targetFor(cfg.upstream, req.url); } catch (e) {
    return sendJson(res, 502, { error: { message: '上游地址格式不对：' + cfg.upstream } });
  }
  return forward(req, res, target);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    const rq = http.get({ host: '127.0.0.1', port: PORT, path: '/__gw/ping', timeout: 1500 }, (r) => {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { if (b.length < 4096) b += c; });
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch (err) {}
        if (j && j.app === 'llm-gateway') {
          console.log('网关已经在运行了：http://127.0.0.1:' + PORT + '/');
          console.log('直接打开页面即可，本窗口可以关掉。');
          if (AUTO_OPEN) openBrowser('http://127.0.0.1:' + PORT + '/');
        } else {
          console.log('端口 ' + PORT + ' 被别的程序占着。换端口启动：node q4代理.js --port=8012');
        }
      });
    });
    rq.on('timeout', () => { rq.destroy(); console.log('端口 ' + PORT + ' 已被占用。换端口：node q4代理.js --port=8012'); });
    rq.on('error', () => { console.log('端口 ' + PORT + ' 已被占用。换端口：node q4代理.js --port=8012'); });
  } else {
    console.log('启动失败：' + e.message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const cfg = readConfig();
  console.log('==========================================');
  console.log(' 本机代理（网关）已启动');
  console.log(' 工作台：http://127.0.0.1:' + PORT + '/');
  console.log(' 接口：  http://127.0.0.1:' + PORT + '/v1  ->  ' + cfg.upstream);
  console.log(' 配置页：http://127.0.0.1:' + PORT + '/setup');
  console.log(' 把网页里的 Base URL 填成 http://127.0.0.1:' + PORT + '/v1 即可。按 Ctrl+C 停止。');
  console.log('==========================================');
  if (AUTO_OPEN) openBrowser('http://127.0.0.1:' + PORT + (cfg.configured && cfg.apiKey ? '/' : '/setup'));
});

function openBrowser(url) {
  if (process.platform !== 'win32') return;
  require('child_process').exec('start "" "' + url + '"', () => {});
}