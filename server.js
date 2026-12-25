'use strict';

// 外贸单证调度台 · 团队共享中转服务
// 功能：托管前端页面 + 用服务端持有的 GitHub 令牌读写私有数据仓库（成员只需团队访问口令，无需各自生成令牌）
// 仅依赖 Node.js 内置模块与 Node 18+ 内置 fetch。

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); }
  catch { return {}; }
}
const cfg = loadConfig();
const GH_TOKEN = process.env.GH_TOKEN || cfg.token || '';
const GH_OWNER = process.env.GH_OWNER || cfg.owner || '';
const GH_REPO = process.env.GH_REPO || cfg.repo || '';
const GH_BRANCH = process.env.GH_BRANCH || cfg.branch || 'main';
const TEAM_CODE = String(process.env.TEAM_CODE || cfg.accessCode || '');
const GH_API = String(process.env.GH_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const PORT = Number(process.env.PORT) || 3000;

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/favicon.ico': { file: 'icon.svg', type: 'image/svg+xml' },
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 3 * 1024 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const failWindow = new Map(); // ip -> { count, resetAt }

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkCode(req) {
  if (!TEAM_CODE) return { ok: false, status: 500, message: '服务端尚未配置团队访问口令' };
  const ip = clientIp(req);
  const now = Date.now();
  const rec = failWindow.get(ip);
  if (rec && rec.resetAt > now && rec.count >= 15) {
    return { ok: false, status: 429, message: '口令错误次数过多，请 10 分钟后再试' };
  }
  const got = String(req.headers['x-team-code'] || '');
  const a = Buffer.from(got);
  const b = Buffer.from(TEAM_CODE);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const cur = rec && rec.resetAt > now ? rec : { count: 0, resetAt: now + 10 * 60 * 1000 };
    cur.count += 1;
    failWindow.set(ip, cur);
    if (failWindow.size > 5000) failWindow.clear();
    return { ok: false, status: 401, message: '访问口令不正确' };
  }
  failWindow.delete(ip);
  return { ok: true };
}

async function gh(method, apiPath, body) {
  const headers = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'trade-docs-relay',
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(GH_API + apiPath, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: res.status, json };
}

function passThrough(res, r, okStatuses = [200, 201]) {
  if (okStatuses.includes(r.status)) return sendJson(res, 200, r.json ?? {});
  if (r.status === 409) return sendJson(res, 409, { message: 'CONFLICT' });
  if (r.status === 404) return sendJson(res, 404, { message: 'NOT_FOUND' });
  if (r.status === 401 || r.status === 403) {
    return sendJson(res, 502, { message: '同步服务无法访问 GitHub（服务端令牌可能已过期或权限不足）' });
  }
  return sendJson(res, 502, { message: (r.json && r.json.message) || `GitHub 请求失败（${r.status}）` });
}

function safeDataName(name) {
  const n = String(name || '');
  if (!n || n.length > 80) return '';
  if (n !== n.trim()) return '';
  if (/[\/\\\0:*?"<>|]/.test(n)) return '';
  if (n === '.' || n === '..' || n.startsWith('.')) return '';
  if (!n.toLowerCase().endsWith('.json')) return '';
  return n;
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  const auth = checkCode(req);
  if (!auth.ok) return sendJson(res, auth.status, { message: auth.message });
  if (!GH_TOKEN || !GH_OWNER || !GH_REPO) return sendJson(res, 500, { message: '服务端尚未配置 GitHub 数据仓库' });

  const method = req.method || 'GET';
  const repoBase = `/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents`;
  const ref = encodeURIComponent(url.searchParams.get('ref') || GH_BRANCH);

  try {
    if (route === '/api/info' && method === 'GET') {
      return sendJson(res, 200, {
        owner: GH_OWNER,
        repo: GH_REPO,
        branch: GH_BRANCH,
        webUrl: `https://github.com/${GH_OWNER}/${GH_REPO}`,
      });
    }
    if (route === '/api/dir' && method === 'GET') {
      const r = await gh('GET', `${repoBase}/data?ref=${ref}`);
      return passThrough(res, r);
    }
    if (route === '/api/file') {
      const name = safeDataName(url.searchParams.get('name'));
      if (!name) return sendJson(res, 400, { message: '文件名不合法' });
      const filePath = `${repoBase}/data/${encodeURIComponent(name)}`;
      if (method === 'GET') {
        const r = await gh('GET', `${filePath}?ref=${ref}`);
        return passThrough(res, r);
      }
      if (method === 'PUT') {
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { message: '请求内容不是有效 JSON' }); }
        if (typeof body.content !== 'string' || !body.content) return sendJson(res, 400, { message: '缺少文件内容' });
        const payload = { message: String(body.message || '更新车次单证资料'), content: body.content, branch: String(body.branch || GH_BRANCH) };
        if (body.sha) payload.sha = String(body.sha);
        if (!payload.sha) {
          // 新建车次前先检查同名文件是否已存在：存在则按冲突返回，由前端提示「载入对方版本 / 确认覆盖」
          const exist = await gh('GET', `${filePath}?ref=${encodeURIComponent(payload.branch)}`);
          if (exist.status === 200) return sendJson(res, 409, { message: 'CONFLICT' });
        }
        const r = await gh('PUT', filePath, payload);
        return passThrough(res, r, [200, 201]);
      }
      if (method === 'DELETE') {
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { message: '请求内容不是有效 JSON' }); }
        if (!body.sha) return sendJson(res, 400, { message: '缺少文件版本 sha' });
        const r = await gh('DELETE', filePath, { message: String(body.message || '删除车次单证资料'), sha: String(body.sha), branch: String(body.branch || GH_BRANCH) });
        return passThrough(res, r, [200]);
      }
      return sendJson(res, 405, { message: '不支持的请求方法' });
    }
    return sendJson(res, 404, { message: '接口不存在' });
  } catch (e) {
    return sendJson(res, 502, { message: `同步服务请求 GitHub 失败：${e.message || e}` });
  }
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let pathname = url.pathname;
  try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
  const item = STATIC_FILES[pathname];
  if (!item) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  fs.readFile(path.join(ROOT, item.file), (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': item.type,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => sendJson(res, 500, { message: `服务异常：${e.message || e}` }));
    return;
  }
  serveStatic(req, res, url);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[trade-docs-relay] listening on 0.0.0.0:${PORT}`);
  console.log(`[trade-docs-relay] data repo=${GH_OWNER}/${GH_REPO} branch=${GH_BRANCH} token=${GH_TOKEN ? 'set' : 'MISSING'} teamCode=${TEAM_CODE ? 'set' : 'MISSING'}`);
});
