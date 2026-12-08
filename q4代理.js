/**
 * 本机小代理：浏览器 → 本机 8011 → 192.168.1.216:8010
 * 用途：8010 公共入口会拒绝带 Origin 的浏览器请求（403），这个代理替浏览器转发并补上跨域头。
 * 用法：node q4代理.js
 * 然后把网页的 Base URL 改成 http://127.0.0.1:8011/v1
 */
const http = require('http');

const UP = new URL(process.env.UP || 'http://192.168.1.216:8010');
const PORT = Number(process.env.PORT || 8011);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Max-Age': '600'
};
const DROP = new Set(['host', 'origin', 'referer', 'connection']);

http.createServer((req, res) => {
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
  console.log('代理已启动：http://127.0.0.1:' + PORT + '/v1  ->  ' + UP.href);
  console.log('把网页里的 Base URL 填成 http://127.0.0.1:' + PORT + '/v1 即可。按 Ctrl+C 停止。');
});
