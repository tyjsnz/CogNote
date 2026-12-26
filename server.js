const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec, spawn } = require('node:child_process');
const { Indexer } = require('./src/indexer');
const { SearchEngine } = require('./src/search');
const { DeepSeekAI, AIError } = require('./src/ai');
const notesApi = require('./src/notes');
const { ReviewManager } = require('./src/review');
const { CloudSync, SYNC_STATE_DIR } = require('./src/cloudsync');
const { extractZip } = require('./src/zipextract');
const e2ee = require('./src/e2ee');
// 复用前端同一份 Markdown 规范化实现（单一规则源，避免前后端规则漂移）
require('./public/markdown.js');
const { normalizeMarkdownSource } = globalThis;

const ROOT = __dirname;

// 打包为独立 exe 时(process.pkg)，可写数据放在 exe 旁的 data 目录；开发模式使用项目根 config.json
// Electron 桌面模式（desktop/main.js 注入 COGNOTE_DESKTOP=1）：数据写 KB_DATA_DIR（应用用户目录），不弹浏览器
const IS_PKG = !!process.pkg;
const IS_DESKTOP = !!process.env.COGNOTE_DESKTOP;
const EXE_DIR = IS_PKG ? path.dirname(process.execPath) : ROOT;
const DATA_DIR = process.env.KB_DATA_DIR || path.join(EXE_DIR, 'data');
const CONFIG_PATH = (IS_PKG || IS_DESKTOP) ? path.join(DATA_DIR, 'config.json') : path.join(ROOT, 'config.json');
// v1.1: 索引持久化路径
const INDEX_PATH = (IS_PKG || IS_DESKTOP) ? path.join(DATA_DIR, 'index.json') : path.join(ROOT, '.index.json');
// v1.4: 复习数据目录
const REVIEW_DIR = (IS_PKG || IS_DESKTOP) ? DATA_DIR : ROOT;

const DEFAULT_CONFIG = {
  notesDir: '',
  notesDirs: [],
  reviewDirs: [],
  // 多目录索引：关闭时只索引第一个笔记目录，开启时索引全部笔记目录
  multiDirIndex: false,
  port: 8570,
  host: '127.0.0.1',
  deepseek: { apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutMs: 120000 },
  ai: { provider: 'deepseek', apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutMs: 120000 },
  index: { maxFileSizeKb: 2048, ignoreDirs: ['.git', 'node_modules', 'img', 'images', '.obsidian', '.trash', '.vscode', '_attachments', '.cognote-sync'] },
  // 附件：复制/保存时可选把远程图片本地化（默认关闭）
  attachments: { localizeRemoteImages: false },
  // 云端同步：dir 留空时自动使用 <EXE_DIR>/云端同步
  cloud: { enabled: false, url: '', token: '', dir: '', intervalSec: 60, encrypt: false, passphrase: '', localEncrypt: false },
  // 自动更新：url 留空使用官网默认更新源（downloads/latest.json）
  update: { url: '' },
  // 访问鉴权：对外部署（PWA / 公网实例）时开启，桌面本地使用保持关闭
  auth: { enabled: false, password: '', secret: '', sessionDays: 30 },
};

// AI 服务商默认配置
const AI_PROVIDER_DEFAULTS = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com', model: 'gpt-4o' },
  claude: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
  moonshot: { baseUrl: 'https://api.moonshot.cn', model: 'moonshot-v1-8k' },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  ollama: { baseUrl: 'http://localhost:11434', model: 'llama3' },
  custom: { baseUrl: '', model: '' },
};

function ensureDataDir() {
  if (IS_PKG || IS_DESKTOP) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    cfg.deepseek = { ...DEFAULT_CONFIG.deepseek, ...(cfg.deepseek || {}) };
    cfg.ai = { ...DEFAULT_CONFIG.ai, ...(cfg.ai || {}) };
    cfg.index = { ...DEFAULT_CONFIG.index, ...(cfg.index || {}) };
    cfg.cloud = { ...DEFAULT_CONFIG.cloud, ...(cfg.cloud || {}) };
    cfg.attachments = { ...DEFAULT_CONFIG.attachments, ...(cfg.attachments || {}) };
    cfg.auth = { ...DEFAULT_CONFIG.auth, ...(cfg.auth || {}) };
    if (!cfg.index.ignoreDirs.includes('_attachments')) cfg.index.ignoreDirs.push('_attachments');
    if (!cfg.index.ignoreDirs.includes(SYNC_STATE_DIR)) cfg.index.ignoreDirs.push(SYNC_STATE_DIR);
    // 兼容旧 notesDir → notesDirs
    if (!cfg.notesDirs || !cfg.notesDirs.length) {
      cfg.notesDirs = cfg.notesDir ? [cfg.notesDir] : [];
    }
    // 确保 reviewDirs 存在
    if (!cfg.reviewDirs) cfg.reviewDirs = [];
    cfg.multiDirIndex = !!cfg.multiDirIndex;
    return cfg;
  } catch (err) {
    const base = (IS_PKG || IS_DESKTOP) ? DEFAULT_CONFIG : JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const cfg = { ...base, deepseek: { ...DEFAULT_CONFIG.deepseek, ...(base.deepseek || {}) }, ai: { ...DEFAULT_CONFIG.ai, ...(base.ai || {}) }, index: { ...DEFAULT_CONFIG.index, ...(base.index || {}) }, cloud: { ...DEFAULT_CONFIG.cloud, ...(base.cloud || {}) }, attachments: { ...DEFAULT_CONFIG.attachments, ...(base.attachments || {}) }, auth: { ...DEFAULT_CONFIG.auth, ...(base.auth || {}) } };
    if (!cfg.index.ignoreDirs.includes('_attachments')) cfg.index.ignoreDirs.push('_attachments');
    if (!cfg.index.ignoreDirs.includes(SYNC_STATE_DIR)) cfg.index.ignoreDirs.push(SYNC_STATE_DIR);
    if (!cfg.notesDirs || !cfg.notesDirs.length) {
      cfg.notesDirs = cfg.notesDir ? [cfg.notesDir] : [];
    }
    // 确保 reviewDirs 存在
    if (!cfg.reviewDirs) cfg.reviewDirs = [];
    cfg.multiDirIndex = !!cfg.multiDirIndex;
    return cfg;
  }
}

function initConfig() {
  // 打包模式首次运行：若 data/config.json 不存在，写入默认配置
  if (IS_PKG || IS_DESKTOP) {
    ensureDataDir();
    if (!fs.existsSync(CONFIG_PATH)) {
      const base = { ...DEFAULT_CONFIG };
      if (IS_DESKTOP) {
        // 桌面版：默认笔记目录 ~/Documents/Cognote（首次启动自动创建），云端目录放用户数据目录
        const docs = path.join(os.homedir(), 'Documents', 'Cognote');
        try { fs.mkdirSync(docs, { recursive: true }); } catch { /* 忽略 */ }
        base.notesDir = docs;
        base.notesDirs = [docs];
        base.cloud = { ...DEFAULT_CONFIG.cloud, dir: path.join(DATA_DIR, '云端同步') };
      } else {
        let notesDir = '';
        try { notesDir = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).notesDir || ''; } catch {}
        base.notesDir = notesDir;
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(base, null, 2), 'utf8');
    }
  } else if (!fs.existsSync(CONFIG_PATH)) {
    ensureDataDir();
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
  }
}

initConfig();
let config = loadConfig();
let indexer = null;
let search = null;
const aiCfg = config.ai || config.deepseek;
let ai = new DeepSeekAI(aiCfg);
let review = null;
// 自动更新进行中标记（防止并发触发）
const updateState = { running: false };

// ---------- 访问鉴权 ----------
// 公网 / PWA 部署时开启：登录后发放 HMAC 签名的会话 Cookie。
// 桌面本地实例（host=127.0.0.1）默认关闭，不改变原有使用方式。
const AUTH_COOKIE = 'cognote_session';

function authEnabled() {
  return !!(config.auth && config.auth.enabled && config.auth.password);
}

function authSecret() {
  if (!config.auth.secret) {
    config.auth.secret = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8'); } catch { /* 只读文件系统忽略 */ }
  }
  return config.auth.secret;
}

function signSession(exp) {
  const payload = String(exp);
  const sig = crypto.createHmac('sha256', authSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return false;
  const i = token.lastIndexOf('.');
  if (i <= 0) return false;
  const payload = token.slice(0, i);
  const sig = token.slice(i + 1);
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = crypto.createHmac('sha256', authSecret()).update(payload).digest('base64url');
  try {
    if (sig.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  } catch { return false; }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  if (!authEnabled()) return true;
  return verifySession(parseCookies(req)[AUTH_COOKIE]);
}

function requestIsHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https';
}

function clientIp(req) {
  // 应用只监听 127.0.0.1，前置 nginx 会覆写 X-Real-IP；
  // X-Forwarded-For 首段可被客户端伪造，这里取最后一段作为兜底。
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real) return real;
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length) return parts[parts.length - 1];
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function sessionCookie(req, maxAgeSec) {
  const parts = [
    AUTH_COOKIE + '=' + encodeURIComponent(signSession(Date.now() + maxAgeSec * 1000)),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + maxAgeSec,
  ];
  if (requestIsHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(req) {
  const parts = [AUTH_COOKIE + '=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (requestIsHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

// 登录失败限流：同一 IP 连续失败 8 次锁 10 分钟（进程内）
const loginFailures = new Map(); // ip -> { fails, until }
function loginLockRemainMs(ip) {
  const rec = loginFailures.get(ip);
  if (!rec || !rec.until) return 0;
  const left = rec.until - Date.now();
  if (left <= 0) { loginFailures.delete(ip); return 0; }
  return left;
}
function recordLoginFailure(ip) {
  const rec = loginFailures.get(ip) || { fails: 0, until: 0 };
  rec.fails += 1;
  if (rec.fails >= 8) {
    rec.until = Date.now() + 10 * 60 * 1000;
    rec.fails = 0;
  }
  loginFailures.set(ip, rec);
}

// ---------- 云端同步 ----------
// 云端笔记目录：默认 <程序目录>/云端同步，可在设置中指定
function cloudDirPath() {
  const raw = (config.cloud && config.cloud.dir) || '';
  return raw ? path.resolve(raw) : path.join(EXE_DIR, '云端同步');
}

function cloudEnabled() {
  return !!(config.cloud && config.cloud.enabled);
}

function cloudConfigured() {
  const c = config.cloud || {};
  return !!(c.enabled && String(c.url || '').trim() && String(c.token || '').trim());
}

function cloudApiBase() {
  return String((config.cloud && config.cloud.url) || '').trim().replace(/\/+$/, '');
}


function cloudPassphrase() {
  return String((config.cloud && config.cloud.passphrase) || '');
}

function cloudPassKey() {
  const pass = cloudPassphrase();
  if (!pass) return null;
  if (!cloudPassKey._cache || cloudPassKey._cache.pass !== pass) {
    cloudPassKey._cache = { pass, key: e2ee.deriveKey(pass) };
  }
  return cloudPassKey._cache.key;
}

function localEncryptEnabled() {
  return !!(config.cloud && config.cloud.localEncrypt && cloudPassphrase());
}

function localEncKey() {
  return localEncryptEnabled() ? cloudPassKey() : null;
}

// 仅对云端同步目录做本地加密：普通本地笔记目录不受影响
function shouldEncryptLocal(absPath) {
  return !!absPath && isCloudPath(absPath) && localEncryptEnabled();
}

function cloudRelFromAbs(absPath) {
  return notesApi.toPosix(path.relative(cloudDirPath(), absPath)) || path.basename(absPath);
}

function decodeLocalBuf(absPath, buf) {
  if (!isCloudPath(absPath) || !e2ee.isEncrypted(buf)) return buf;
  const key = cloudPassKey();
  if (!key) throw new Error('该云同步文件为本地加密数据，请在设置中填写加密口令');
  return e2ee.decrypt(key, buf, cloudRelFromAbs(absPath));
}

async function readLocalPlain(absPath) {
  const buf = await fsp.readFile(absPath);
  return decodeLocalBuf(absPath, buf);
}

async function writeLocalPlain(absPath, plain, mtimeMs) {
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  let out = Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8');
  if (shouldEncryptLocal(absPath)) {
    out = e2ee.encrypt(localEncKey(), out, cloudRelFromAbs(absPath));
  }
  await fsp.writeFile(absPath, out);
  if (mtimeMs) {
    try { await fsp.utimes(absPath, new Date(mtimeMs), new Date(mtimeMs)); } catch {}
  }
  return out;
}

// 运行时生效的笔记目录：用户配置的目录 + 云端目录（云端目录始终参与索引）
function effectiveDirs() {
  let dirs = (config.notesDirs || []).filter((d) => d && fs.existsSync(d));
  if (!dirs.length && config.notesDir && fs.existsSync(config.notesDir)) dirs = [config.notesDir];
  if (cloudEnabled()) {
    const cd = cloudDirPath();
    try { fs.mkdirSync(cd, { recursive: true }); } catch {}
    if (fs.existsSync(cd)) dirs.push(cd);
  }
  return [...new Set(dirs)];
}

function isCloudPath(p) {
  if (!p) return false;
  const cd = cloudDirPath();
  const abs = path.resolve(p);
  return abs === cd || abs.startsWith(cd + path.sep);
}

// 云端 sync-server 通用请求（分享等管理 API 代理，Bearer Token 鉴权）
async function syncRequest(method, apiPath, body) {
  const cfg = config.cloud || {};
  if (!cfg.url || !cfg.token) throw new Error('云端同步未配置，请先在设置中启用');
  const url = String(cfg.url).replace(/\/+$/, '') + apiPath;
  const opts = { method, headers: { Authorization: 'Bearer ' + cfg.token } };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}

// 收集分享范围内的文件路径（相对云端根，posix 分隔）：
// 目录 → 递归所有 md；并从 md 内容提取 ①/api/file?rel=... 引用（含云端根 _attachments/）
// ②markdown 相对引用（如 figures/xxx.png，按笔记所在目录解析）——保证图片等资源随分享可访问
function collectSharePaths(dirRel) {
  const cd = cloudDirPath();
  const clean = String(dirRel || '').trim().replace(/^\/+|\/+$/g, '');
  const base = clean ? path.join(cd, ...clean.split('/')) : cd;
  if (!fs.existsSync(base)) throw new Error('分享目标不存在: ' + (clean || '(云端根目录)'));
  const out = new Set();
  // 相对云端根的 posix 路径 → 存在且不越界则加入分享
  const addRef = (rel) => {
    if (!rel) return;
    const abs = path.resolve(cd, ...rel.split('/'));
    if (abs !== cd && !abs.startsWith(cd + path.sep)) return; // 防越界
    try {
      if (fs.statSync(abs).isFile()) out.add(path.relative(cd, abs).split(path.sep).join('/'));
    } catch { /* 文件不存在则跳过 */ }
  };
  const addAttachments = (mdAbs) => {
    let txt = '';
    try { txt = fs.readFileSync(mdAbs, 'utf8'); } catch { return; }
    const mdDirRel = path.relative(cd, path.dirname(mdAbs)).split(path.sep).join('/');
    let m;
    // ① /api/file?rel=...（云端根相对，_attachments 及任意附件路径）
    const reApi = /\/api\/file\?rel=([^)&\s"']+)/g;
    while ((m = reApi.exec(txt))) {
      let rel = m[1];
      try { rel = decodeURIComponent(rel); } catch {}
      rel = rel.replace(/^\.\//, '').replace(/^\/+/, '');
      addRef(rel);
    }
    // ② markdown 相对文件引用（图片/PDF/Office 等），按笔记所在目录解析
    const reMd = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
    while ((m = reMd.exec(txt))) {
      let p = m[1];
      if (!p || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.charAt(0) === '/' || p.charAt(0) === '#') continue;
      p = p.split(/[?#]/)[0].replace(/\\/g, '/');
      try { p = decodeURIComponent(p); } catch {}
      if (!/\.(png|jpe?g|gif|webp|svg|bmp|ico|pdf|docx?|xlsx?|pptx?|zip|txt|csv|mp[34]|webm|wav|ogg)$/i.test(p)) continue;
      if (p.startsWith('_attachments/')) addRef(p); // 附件统一在云端根 _attachments/
      else addRef((mdDirRel ? mdDirRel + '/' : '') + p);
    }
  };
  const st = fs.statSync(base);
  if (st.isFile()) {
    const rel = (clean || path.basename(base)).split(path.sep).join('/');
    out.add(rel);
    if (/\.md$/i.test(rel)) addAttachments(base);
  } else {
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        if (name === '.cognote-sync') continue;
        const abs = path.join(dir, name);
        let s;
        try { s = fs.statSync(abs); } catch { continue; }
        if (s.isDirectory()) walk(abs);
        else if (/\.md$/i.test(name)) {
          out.add(path.relative(cd, abs).split(path.sep).join('/'));
          addAttachments(abs);
        }
      }
    };
    walk(base);
  }
  return [...out];
}

const cloudSync = new CloudSync({
  getCloudDir: cloudDirPath,
  getConfig: () => config.cloud || {},
  onApplied: (summary) => {
    // 同步落地的文件需要更新索引，保证搜索/AI 立刻可用
    let touched = false;
    for (const rel of summary.changedPaths || []) {
      const abs = path.join(cloudDirPath(), ...rel.split('/'));
      if (fs.existsSync(abs)) { indexer.add(abs); touched = true; }
    }
    for (const rel of summary.removedPaths || []) {
      indexer.remove(path.join(cloudDirPath(), ...rel.split('/')));
      touched = true;
    }
    if (touched) {
      search = new SearchEngine(indexer);
      scheduleIndexSave();
    }
  },
});



// 本次实际参与索引的根目录：关闭「多目录索引」时只取第一个（云端目录始终包含）
function indexScopeFor(dirs) {
  const scope = dirs.slice(0, 1);
  if (config.multiDirIndex) scope.push(...dirs.slice(1));
  if (cloudEnabled()) {
    const cd = cloudDirPath();
    if (!scope.includes(cd)) scope.push(cd);
  }
  return [...new Set(scope.map((d) => path.resolve(d)))];
}

function scopeEquals(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((d, i) => d === b[i]);
}

// 复习数据的 key 必须与索引 key 保持同一形态，索引范围变化时同步迁移
function initReview() {
  review = new ReviewManager(REVIEW_DIR);
  // 用「当前索引范围 + 所有已配置笔记目录」的目录名做 key 迁移，
  // 这样即使某个目录刚被删除，它的历史 key 也能在切回单目录模式时正确去前缀
  const names = new Set(indexer.scope.map((d) => path.basename(d)));
  for (const d of config.notesDirs || []) if (d) names.add(path.basename(d));
  const r = review.setKeyMode(indexer.prefixActive, [...names]);
  if (r.changed) console.log(`[Cognote] 复习数据 key 已同步: ${r.count} 条`);
}

// 启动只做「轻量初始化」：解析目录 + 建空索引实例，保证 HTTP 服务能立刻监听。
// 真正的索引加载/扫描/保存（大库或慢盘上可能几十秒）放到监听之后的后台执行，
// 避免桌面端 30 秒启动超时（Windows 冷启动 + 杀毒扫描 / NAS 目录时尤其明显）。
function indexerDecodeFile(absPath, buf) {
  try { return decodeLocalBuf(absPath, buf); }
  catch (e) { throw e; }
}

function makeIndexer(dirs, scope) {
  return new Indexer(dirs[0], {
    ...config.index,
    ignoreDirs: config.index.ignoreDirs,
    scope,
    indexPath: INDEX_PATH,
    decodeFile: indexerDecodeFile,
  });
}

function prepareIndexerLight() {
  let dirs = effectiveDirs();
  dirs = dirs.filter((d, i, arr) => !arr.some((o, j) => j !== i && path.resolve(d).startsWith(path.resolve(o) + path.sep)));
  if (!dirs.length) {
    const scanDir = path.join(EXE_DIR, '.empty-notes');
    try { fs.mkdirSync(scanDir, { recursive: true }); } catch {}
    dirs = [scanDir];
  }
  config.notesDir = dirs[0];
  const scope = indexScopeFor(dirs);
  indexer = makeIndexer(dirs, scope);
  search = new SearchEngine(indexer);
  initReview();
  console.log(`[Cognote] 索引范围: ${indexer.scope.length} 个目录${indexer.prefixActive ? '（key 带目录前缀）' : ''}`);
}

let indexing = false;
let indexCacheReady = false;

// 索引写盘防抖：每次保存 100+ MB 时不再同步阻塞请求线程；短时间内多次改动只写一次。
let indexSaveTimer = null;
let indexSaveRunning = false;
let indexSaveDirty = false;
function scheduleIndexSave(delay = 1200) {
  indexSaveDirty = true;
  // 启动扫描/重建期间先不写盘，结束后统一保存，避免与重建的 saveAsync 互相覆盖
  if (indexing) return;
  if (indexSaveTimer) clearTimeout(indexSaveTimer);
  indexSaveTimer = setTimeout(() => {
    indexSaveTimer = null;
    flushIndexSave().catch((err) => console.error('[Cognote] 索引保存失败: ' + err.message));
  }, delay);
  if (indexSaveTimer.unref) indexSaveTimer.unref();
}
async function flushIndexSave() {
  if (indexSaveRunning) return;
  indexSaveRunning = true;
  try {
    while (indexSaveDirty) {
      indexSaveDirty = false;
      const idx = indexer;
      const r = await idx.saveAsync(INDEX_PATH);
      if (r && r.ok === false) console.error('[Cognote] 索引保存失败: ' + r.error);
    }
  } finally {
    indexSaveRunning = false;
  }
}

function startIndexingInBackground() {
  if (indexing) return;
  indexing = true;
  const t0 = Date.now();
  const tick = setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    if (s > 0 && s % 5 === 0) console.log(`[Cognote] 索引构建中… 已用 ${s}s`);
  }, 1000);
  if (tick.unref) tick.unref();
  // 让当前事件循环先完成监听与首屏响应，再开始重活
  setTimeout(async () => {
    try {
      const info = await rebuildIndexerAsync(true);
      const cost = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Cognote] 扫描完成: ${info.total} 篇笔记${info.added ? `, 新增 ${info.added}` : ''}${info.updated ? `, 更新 ${info.updated}` : ''}${info.removed ? `, 删除 ${info.removed}` : ''}${info.errors ? `, ${info.errors} 个读取错误` : ''}（用时 ${cost}s）`);
    } catch (err) {
      console.error(`[Cognote] 索引构建失败: ${err.message}`);
    } finally {
      clearInterval(tick);
      indexing = false;
      // 重建期间产生的编辑/云同步改动：重建自身已保存一次，但这里再兜底落盘一次
      if (indexSaveDirty) scheduleIndexSave(500);
    }
  }, 0);
}

function rebuildIndexer(incremental = false) {
  // 支持多目录：优先使用 notesDirs 数组，兼容旧 notesDir；云端目录自动追加
  let dirs = effectiveDirs();
  // 过滤掉被其他根目录包含的子目录，避免重复索引
  dirs = dirs.filter((d, i, arr) => !arr.some((o, j) => j !== i && path.resolve(d).startsWith(path.resolve(o) + path.sep)));
  if (!dirs.length) {
    // 没有有效目录：用临时空目录保证服务可启动
    const scanDir = path.join(EXE_DIR, '.empty-notes');
    try { fs.mkdirSync(scanDir, { recursive: true }); } catch {}
    dirs = [scanDir];
  }
  // 向后兼容：notesDir 设为第一个目录
  config.notesDir = dirs[0];
  const scope = indexScopeFor(dirs);
  indexer = makeIndexer(dirs, scope);
  console.log(`[Cognote] 索引范围: ${indexer.scope.length} 个目录${indexer.prefixActive ? '（key 带目录前缀）' : ''}`);
  // v1.1: 尝试加载已保存的索引（索引范围不一致时放弃缓存，改为全量重建）
  if (incremental && fs.existsSync(INDEX_PATH)) {
    const loadResult = indexer.load(INDEX_PATH);
    if (loadResult.ok && scopeEquals(loadResult.scope || [indexer.notesDir], indexer.scope)) {
      console.log(`[Cognote] 已加载缓存索引: ${loadResult.docs} 篇笔记, ${loadResult.tokens} 个词元`);
      const info = indexer.incrementalScan();
      search = new SearchEngine(indexer);
      initReview();
      // 增量更新后保存
      indexer.save(INDEX_PATH);
      return info;
    }
    if (loadResult.ok) {
      // 索引范围变化：若只是新增目录（常见于启用云端同步），迁移 key 前缀后继续用缓存，
      // 避免重读整个笔记库（NAS / 云盘目录下可能非常慢）
      const oldScope = loadResult.scope || [indexer.notesDir];
      const addOnly = oldScope.every((d) => indexer.scope.some((s) => path.resolve(s) === path.resolve(d)));
      const removeOnly = indexer.scope.every((s) => oldScope.some((d) => path.resolve(d) === path.resolve(s)));
      if ((addOnly || removeOnly) && indexer.rekeyForScope(oldScope)) {
        console.log('[Cognote] 索引范围已扩展，已迁移缓存索引的前缀（无需全量重读）');
        const info = indexer.incrementalScan();
        search = new SearchEngine(indexer);
        initReview();
        indexer.save(INDEX_PATH);
        return info;
      }
      console.log('[Cognote] 索引范围已变化，忽略缓存并全量重建索引');
      // load() 已把旧文档读入内存，必须重建 Indexer 丢弃它们，否则旧 key 会残留
      indexer = makeIndexer(dirs, scope);
    }
  }
  // 全量扫描（新 Indexer 的 docs 为空，被移除目录的条目自然从索引表中消失）
  const info = indexer.scan();
  search = new SearchEngine(indexer);
  initReview();
  // 扫描后保存索引
  try { indexer.save(INDEX_PATH); } catch {}
  return info;
}

// 异步版索引构建：与 rebuildIndexer 逻辑一致，但遍历/加载/保存都分批让出事件循环，
// 保证后台建索引期间 HTTP 服务（打开笔记、列表、draw.io）保持流畅。
async function rebuildIndexerAsync(incremental = false) {
  // 重建期间暂停防抖保存，避免旧索引的延迟写盘覆盖新结果
  if (indexSaveTimer) { clearTimeout(indexSaveTimer); indexSaveTimer = null; }
  indexSaveDirty = false;
  indexCacheReady = false;
  let dirs = effectiveDirs();
  dirs = dirs.filter((d, i, arr) => !arr.some((o, j) => j !== i && path.resolve(d).startsWith(path.resolve(o) + path.sep)));
  if (!dirs.length) {
    const scanDir = path.join(EXE_DIR, '.empty-notes');
    try { fs.mkdirSync(scanDir, { recursive: true }); } catch {}
    dirs = [scanDir];
  }
  config.notesDir = dirs[0];
  const scope = indexScopeFor(dirs);
  indexer = makeIndexer(dirs, scope);
  search = new SearchEngine(indexer);
  console.log(`[Cognote] 索引范围: ${indexer.scope.length} 个目录${indexer.prefixActive ? '（key 带目录前缀）' : ''}`);
  if (incremental && fs.existsSync(INDEX_PATH)) {
    const loadResult = await indexer.loadAsync(INDEX_PATH);
    if (loadResult.ok && scopeEquals(loadResult.scope || [indexer.notesDir], indexer.scope)) {
      console.log(`[Cognote] 已加载缓存索引: ${loadResult.docs} 篇笔记, ${loadResult.tokens} 个词元${loadResult.legacy ? '（旧格式，将迁移）' : ''}`);
      indexCacheReady = true;
      search = new SearchEngine(indexer);
      const info = await indexer.incrementalScanAsync();
      search = new SearchEngine(indexer);
      initReview();
      // 没有变更且已是 v3 分片缓存时跳过整库重写，进一步缩短启动时间
      if (loadResult.legacy || info.added || info.updated || info.removed) await indexer.saveAsync(INDEX_PATH);
      return info;
    }
    if (loadResult.ok) {
      const oldScope = loadResult.scope || [indexer.notesDir];
      const addOnly = oldScope.every((d) => indexer.scope.some((s) => path.resolve(s) === path.resolve(d)));
      const removeOnly = indexer.scope.every((s) => oldScope.some((d) => path.resolve(d) === path.resolve(s)));
      if ((addOnly || removeOnly) && indexer.rekeyForScope(oldScope)) {
        console.log('[Cognote] 索引范围已扩展，已迁移缓存索引的前缀（无需全量重读）');
        indexCacheReady = true;
        search = new SearchEngine(indexer);
        const info = await indexer.incrementalScanAsync();
        search = new SearchEngine(indexer);
        initReview();
        if (loadResult.legacy || info.added || info.updated || info.removed) await indexer.saveAsync(INDEX_PATH);
        return info;
      }
      console.log('[Cognote] 索引范围已变化，忽略缓存并全量重建索引');
      indexer = makeIndexer(dirs, scope);
      search = new SearchEngine(indexer);
    }
  }
  const info = await indexer.scanAsync();
  search = new SearchEngine(indexer);
  initReview();
  indexCacheReady = true;
  try { await indexer.saveAsync(INDEX_PATH); } catch {}
  return info;
}

function saveConfig(next) {
  initConfig();
  config = { ...config, ...next };
  if (next.deepseek) config.deepseek = { ...(loadConfig().deepseek || config.deepseek), ...(next.deepseek || {}) };
  if (next.ai) config.ai = { ...(loadConfig().ai || config.ai), ...(next.ai || {}) };
  if (next.index) config.index = { ...(loadConfig().index || config.index), ...(next.index || {}) };
  if (next.cloud) config.cloud = { ...(loadConfig().cloud || config.cloud), ...(next.cloud || {}) };
  if (next.auth) config.auth = { ...(loadConfig().auth || config.auth), ...(next.auth || {}) };
  // _attachments 始终过滤
  if (config.index?.ignoreDirs && !config.index.ignoreDirs.includes('_attachments')) {
    config.index.ignoreDirs.push('_attachments');
  }
  ensureDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  // 根据 AI 服务商配置初始化 AI
  const aiCfg = config.ai || config.deepseek;
  ai = new DeepSeekAI(aiCfg);
}

// 解析请求指定的笔记目录（多目录模式）；未指定或目录不存在时回退到第一个目录
function resolveNoteDir(dir) {
  return dir && fs.existsSync(dir) ? dir : config.notesDir;
}

function cloudPublicConfig() {
  const c = config.cloud || {};
  const st = cloudSync.status();
  return {
    enabled: !!c.enabled,
    url: c.url || '',
    tokenSet: !!c.token,
    dir: cloudDirPath(),
    intervalSec: c.intervalSec || 60,
    encrypt: !!c.encrypt,
    passphraseSet: !!(c.passphrase && String(c.passphrase).trim()),
    localEncrypt: !!c.localEncrypt,
    ...st,
  };
}

function publicConfig() {
  const c = JSON.parse(JSON.stringify(config));
  if (c.deepseek) delete c.deepseek.apiKey;
  if (c.ai) delete c.ai.apiKey;
  // 确保 notesDirs 存在；云端目录也返回给前端（用于目录名前缀识别）
  if (!c.notesDirs) c.notesDirs = c.notesDir ? [c.notesDir] : [];
  if (cloudEnabled()) {
    const cd = cloudDirPath();
    if (!c.notesDirs.some((d) => path.resolve(d) === cd)) c.notesDirs.push(cd);
  }
  // 确保 reviewDirs 存在
  if (!c.reviewDirs) c.reviewDirs = [];
  // 云端同步：不返回 token/口令，只返回是否已设置
  delete c.cloud;
  // 鉴权：只返回是否启用/是否已设置口令，不泄露口令/密钥
  c.auth = { enabled: authEnabled(), passwordSet: !!(config.auth && String(config.auth.password || '')) };
  return { ...c, aiConfigured: ai.isConfigured(), cloud: cloudPublicConfig(), version: APP_VERSION };
}

// ---------- 自动更新 ----------
const DEFAULT_UPDATE_URL = 'https://cognote.flacn.net/downloads/latest.json';
const APP_VERSION = (() => { try { return require('./package.json').version; } catch { return '0.0.0'; } })();

// 版本比较：a 是否比 b 新（数字分段）
function isNewer(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// 安装形态：git 源码 / 便携包 / pkg 单文件
function installSource() {
  if (IS_PKG) return 'pkg';
  // Electron 桌面版：应用文件在 resources/app，Web 自更新无法重启桌面壳，走安装包更新
  if (IS_DESKTOP) return 'desktop';
  try { if (fs.existsSync(path.join(ROOT, '.git'))) return 'git'; } catch { /* 忽略 */ }
  return 'portable';
}

// 拉取更新源 manifest（8 秒超时）
async function fetchManifest() {
  const url = (config.update && config.update.url) || DEFAULT_UPDATE_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const m = await res.json();
    if (!m || !m.version) throw new Error('更新源格式错误');
    return m;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json',
};

function serveStatic(reqUrl, res) {
  let p = decodeURIComponent(reqUrl.split('?')[0]);
  if (p === '/') p = '/index.html';
  const abs = path.join(ROOT, 'public', p);
  if (!abs.startsWith(path.join(ROOT, 'public'))) return notFound(res);
  let data;
  try {
    // pkg 快照内必须使用同步读取
    data = fs.readFileSync(abs);
  } catch {
    return notFound(res);
  }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(data);
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function revealInExplorer(absPath) {
  const isDir = fs.statSync(absPath).isDirectory();
  let cmd;
  if (process.platform === 'win32') {
    cmd = isDir ? `explorer.exe "${absPath}"` : `explorer.exe /select,"${absPath}"`;
  } else if (process.platform === 'darwin') {
    cmd = `open ${isDir ? '' : '-R '}"${absPath}"`;
  } else {
    cmd = `xdg-open "${isDir ? absPath : path.dirname(absPath)}"`;
  }
  exec(cmd, { windowsHide: true }, () => {});
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 20 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch {
        reject(new Error('无效的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

// 把外部传入的路径解析成索引 key。调用方可能传的是相对路径（不带前缀），
// 也可能是目录树 relPath（多目录时带目录名前缀），这里按「哪个候选存在于索引」判定。
function toIndexKey(rel) {
  const r = notesApi.toPosix(rel);
  if (!r) return r;
  const names = [...new Set(indexer.scope.map((d) => path.basename(d)))];
  const cands = [r];
  for (const n of names) {
    cands.push(n + '/' + r);
    if (r.startsWith(n + '/')) cands.push(r.slice(n.length + 1));
  }
  for (const c of cands) if (indexer.get(c)) return c;
  return r;
}

// 本地变更后调度云端同步（仅当落在云端目录内时）
function touchCloud(...paths) {
  if (!cloudEnabled()) return;
  for (const p of paths) {
    if (p && isCloudPath(p)) { cloudSync.scheduleSoon(); return; }
  }
}

async function migrateCloudLocalEncryption(dir, { decryptKey = null, encryptKey = null }) {
  if (!dir || !fs.existsSync(dir)) return 0;
  const stack = [dir];
  let changed = 0;
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name === SYNC_STATE_DIR) continue;
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) { stack.push(abs); continue; }
      if (!e.isFile()) continue;
      // 与云同步支持的文件类型保持一致（避免漏迁移）
      if (!/\.(md|pdf|txt|drawio|draw\.io|png|jpe?g|gif|webp|svg|docx?|xlsx?|pptx?|zip|js|jsx|ts|tsx|mjs|cjs|py|c|cpp|h|hpp|java|go|rs|sh|bash|json|yaml|yml|toml|xml|html|htm|css|scss|less|sql|csv|log|vue|svelte|rb|php|swift|kt|scala|lua|r|ini|cfg|conf|properties)$/i.test(e.name)) continue;
      let buf;
      try { buf = await fsp.readFile(abs); } catch { continue; }
      const rel = cloudRelFromAbs(abs);
      const wasEncrypted = e2ee.isEncrypted(buf);
      let plain = buf;
      if (wasEncrypted) {
        if (!decryptKey) throw new Error('检测到本地加密文件，但缺少原加密口令，无法转换');
        plain = e2ee.decrypt(decryptKey, buf, rel);
      }
      if (encryptKey) {
        if (wasEncrypted && decryptKey === encryptKey) continue; // 同口令且已加密
        const out = e2ee.encrypt(encryptKey, plain, rel);
        await fsp.writeFile(abs, out);
        changed++;
      } else {
        if (!wasEncrypted) continue;
        await fsp.writeFile(abs, plain);
        changed++;
      }
    }
  }
  return changed;
}

async function readNotePlain(noteDir, relPath) {
  const abs = notesApi.safeResolve(noteDir, relPath);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  const isNetErr = (e) => ['ETIMEDOUT', 'EIO', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(e.code);
  try {
    let content;
    const readOnce = async () => {
      const buf = await fsp.readFile(abs, { signal: ac.signal });
      return decodeLocalBuf(abs, buf).toString('utf8');
    };
    try {
      content = await readOnce();
    } catch (e) {
      if (isNetErr(e)) {
        await new Promise((r) => setTimeout(r, 500));
        content = await readOnce();
      } else throw e;
    }
    const st = await fsp.stat(abs);
    return { relPath: notesApi.toPosix(relPath), content, size: st.size, mtimeMs: st.mtimeMs };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('文件读取超时，请检查 NAS/云盘是否已挂载');
    if (isNetErr(e)) throw new Error('文件内容未下载到本地（云同步未就绪），请打开飞牛同步或检查 NAS 连接后重试');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function writeNotePlain(noteDir, relPath, content) {
  const abs = notesApi.safeResolve(noteDir, relPath);
  await writeLocalPlain(abs, content);
  return { relPath: notesApi.toPosix(relPath) };
}

function ensureDoc(rel) {
  const doc = indexer.get(toIndexKey(rel));
  if (!doc) {
    const e = new Error(`笔记不存在: ${rel}`);
    e.status = 404;
    throw e;
  }
  indexer.ensureBody(doc.relPath); // 缓存索引可能不含正文，AI 调用前回读
  return doc;
}

// ---------- routes ----------
async function handleApi(pathname, req, res, url) {
  // ---- 登录 / 登出 / 鉴权状态（这些接口在鉴权网关处放行）----
  if (pathname === '/api/auth' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, enabled: authEnabled(), authenticated: isAuthed(req) });
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const locked = loginLockRemainMs(ip);
    if (locked > 0) {
      return sendJson(res, 429, { ok: false, error: `尝试次数过多，请 ${Math.ceil(locked / 60000)} 分钟后再试` });
    }
    if (!authEnabled()) return sendJson(res, 200, { ok: true, enabled: false });
    const body = await readBody(req);
    const given = String(body.password || '');
    const want = String(config.auth.password || '');
    const a = Buffer.from(given);
    const b = Buffer.from(want);
    const match = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!match) {
      recordLoginFailure(ip);
      return sendJson(res, 401, { ok: false, error: '口令不正确' });
    }
    loginFailures.delete(ip);
    const days = Math.max(1, Math.min(365, parseInt(config.auth.sessionDays, 10) || 30));
    res.setHeader('Set-Cookie', sessionCookie(req, days * 24 * 3600));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', clearSessionCookie(req));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, publicConfig());
  }

  if (pathname === '/api/cloud/status' && req.method === 'GET') {
    const status = cloudPublicConfig();
    return sendJson(res, 200, { ok: true, status, ...status });
  }

  // 保存云端同步配置（enabled/url/token/dir/intervalSec）；test=true 时仅测试连接不保存
  if (pathname === '/api/cloud/config' && req.method === 'POST') {
    const body = await readBody(req);
    const prev = { ...(config.cloud || {}) };
    const next = { ...prev };
    if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
    if (typeof body.url === 'string') next.url = body.url.trim().replace(/\/+$/, '');
    if (typeof body.token === 'string' && body.token.trim()) next.token = body.token.trim();
    if (typeof body.clearToken === 'boolean' && body.clearToken) next.token = '';
    if (typeof body.dir === 'string') next.dir = body.dir.trim();
    if (body.intervalSec != null) next.intervalSec = Math.max(15, parseInt(body.intervalSec, 10) || 60);
    // 端到端加密：encrypt 开关 + 加密口令（留空表示不修改已保存的口令）
    if (typeof body.encrypt === 'boolean') next.encrypt = body.encrypt;
    if (typeof body.localEncrypt === 'boolean') next.localEncrypt = body.localEncrypt;
    if (typeof body.passphrase === 'string' && body.passphrase.trim()) next.passphrase = body.passphrase.trim();
    if (body.clearPassphrase === true) next.passphrase = '';
    if (next.encrypt && !next.passphrase) throw new Error('开启云端加密前请先设置加密口令');
    if (next.localEncrypt && !next.passphrase) throw new Error('开启本地加密前请先设置加密口令（复用云端加密口令）');
    // 注意：切换云端加密/口令不重置同步状态——state 记录的是「已知的服务端版本 hash」，
    // 保持它可让下一轮按「本地变更 → 上传」覆盖为新密文/明文，避免触发下载旧密文解密失败

    const probeCfg = { enabled: true, url: next.url, token: next.token };

    // 仅测试连接：不保存任何配置
    if (body.test === true) {
      if (!probeCfg.url) throw new Error('请先填写云端服务器地址');
      if (!probeCfg.token) throw new Error('请先填写云端访问 Token');
      const probe = new CloudSync({ getCloudDir: cloudDirPath, getConfig: () => probeCfg });
      try {
        const ping = await probe.ping();
        return sendJson(res, 200, { ok: true, ping });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: '连接云端失败: ' + e.message });
      }
    }

    // 目录变更校验：必须是可创建/可写目录
    if (next.dir && next.dir !== prev.dir && !fs.existsSync(next.dir)) {
      try { fs.mkdirSync(next.dir, { recursive: true }); } catch (e) {
        throw new Error(`云端同步目录无法创建: ${next.dir} (${e.message})`);
      }
    }

    // 启用前后先验证连通性，失败则不保存
    let ping = null;
    if (next.enabled && !prev.enabled) {
      if (!next.url) throw new Error('启用云端同步前请填写服务器地址');
      if (!next.token) throw new Error('启用云端同步前请填写 Token');
      const probe = new CloudSync({ getCloudDir: cloudDirPath, getConfig: () => probeCfg });
      try {
        ping = await probe.ping();
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: '连接云端失败: ' + e.message });
      }
    }

    const prevLocalEncrypt = !!(prev.localEncrypt && String(prev.passphrase || ''));
    const nextLocalEncrypt = !!(next.localEncrypt && String(next.passphrase || ''));
    const localEncryptChanged = prevLocalEncrypt !== nextLocalEncrypt || (nextLocalEncrypt && String(prev.passphrase || '') !== String(next.passphrase || ''));
    let migrated = 0;
    if (localEncryptChanged) {
      // 暂停同步，避免迁移过程中上传半加密/半明文状态
      cloudSync.stopTimer();
      await cloudSync.waitIdle(15000);
      const dir = cloudDirPath(next);
      const oldKey = String(prev.passphrase || '') ? e2ee.deriveKey(String(prev.passphrase)) : null;
      const newKey = String(next.passphrase || '') ? e2ee.deriveKey(String(next.passphrase)) : null;
      if (nextLocalEncrypt && !newKey) throw new Error('开启本地加密需要加密口令');
      migrated = await migrateCloudLocalEncryption(dir, {
        decryptKey: prevLocalEncrypt ? oldKey : null,
        encryptKey: nextLocalEncrypt ? newKey : null,
      });
    }

    config.cloud = next;
    saveConfig({ cloud: next });
    // 启用后自动创建目录并重建索引，加入云端目录
    if (next.enabled) {
      try { fs.mkdirSync(cloudDirPath(), { recursive: true }); } catch {}
    }
    await rebuildIndexerAsync();
    cloudSync.startTimer();
    if (next.enabled && next.url && next.token) cloudSync.scheduleSoon(500);
    return sendJson(res, 200, { ok: true, ping, migrated, cloud: cloudPublicConfig() });
  }

  // 立即同步
  if (pathname === '/api/cloud/sync' && req.method === 'POST') {
    if (!cloudEnabled()) throw new Error('云端同步未启用');
    try {
      const summary = await cloudSync.syncNow();
      if (summary.changedPaths?.length || summary.removedPaths?.length) {
        // 让前端刷新目录树
        return sendJson(res, 200, { ok: true, summary, status: cloudSync.status(), changed: true });
      }
      return sendJson(res, 200, { ok: true, summary, status: cloudSync.status(), changed: false });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message, status: cloudSync.status() });
    }
  }

  // ---------- 分享（代理云端 sync-server） ----------
  // 加密分享：云端已开启 E2EE 时，服务端存的是密文、无法渲染分享页。
  // 创建/改密时用「查看口令」把分享范围内的明文打包加密后一并上传（blob），
  // 查看者输入口令、服务端现场解密——服务端始终拿不到口令，只有密文。
  function buildShareBlob(paths, password) {
    const cd = cloudDirPath();
    const files = {};
    const mtimes = {};
    for (const rel of paths) {
      try {
        const abs = path.join(cd, ...rel.split('/'));
        if (!fs.statSync(abs).isFile()) continue;
        const raw = fs.readFileSync(abs);
        const plain = decodeLocalBuf(abs, raw); // 本地加密存储时透明解密
        files[rel] = Buffer.from(plain).toString('base64');
        mtimes[rel] = Math.round(fs.statSync(abs).mtimeMs);
      } catch { /* 文件已不存在则跳过 */ }
    }
    if (!Object.keys(files).length) throw new Error('分享范围内没有可读文件');
    const salt = crypto.randomBytes(8).toString('hex');
    const payload = Buffer.from(JSON.stringify({ v: 1, files, mtimes }), 'utf8');
    const key = e2ee.deriveKey(password, salt);
    return { salt, blob: e2ee.encrypt(key, payload, 'share').toString('base64') };
  }

  // 创建分享：dir = 云端目录内相对路径（'' 表示整个云端目录）
  if (pathname === '/api/share/create' && req.method === 'POST') {
    const body = await readBody(req);
    if (!cloudEnabled()) throw new Error('云端同步未启用，无法创建分享');
    const cd = cloudDirPath();
    const dir = String(body.dir || '').trim().replace(/^\/+|\/+$/g, '');
    if (dir) {
      const abs = path.resolve(cd, ...dir.split('/'));
      if (abs !== cd && !abs.startsWith(cd + path.sep)) throw new Error('非法分享路径');
    }
    const paths = collectSharePaths(dir);
    if (!paths.length) throw new Error('分享范围内没有可分享的 Markdown 笔记');
    const password = String(body.password || '').trim();
    const enc = (config.cloud || {}).encrypt ? buildShareBlob(paths, password) : null;
    const data = await syncRequest('POST', '/api/shares/create', {
      title: String(body.title || '').trim() || dir.split('/').pop() || '云端笔记',
      paths,
      password,
      expireDays: Number(body.expireDays) || 0,
      ...(enc || {}),
    });
    if (enc && !data.share.enc) {
      throw new Error('云端同步服务端版本过旧，不支持加密分享，请先升级 sync-server 后重试');
    }
    const shareUrl = String((config.cloud || {}).url || '').replace(/\/+$/, '') + '/s/viewer?id=' + data.share.id;
    return sendJson(res, 200, { ok: true, share: { ...data.share, url: shareUrl } });
  }
  // 分享列表
  if (pathname === '/api/cloud/shares' && req.method === 'GET') {
    const data = await syncRequest('GET', '/api/shares');
    const base = String((config.cloud || {}).url || '').replace(/\/+$/, '');
    const shares = (data.shares || []).map((s) => ({ ...s, url: base + '/s/viewer?id=' + s.id }));
    return sendJson(res, 200, { ok: true, shares });
  }
  // 删除分享
  if (pathname === '/api/share/delete' && req.method === 'POST') {
    const body = await readBody(req);
    await syncRequest('POST', '/api/shares/delete', { id: String(body.id || '').trim() });
    return sendJson(res, 200, { ok: true });
  }
  // 停用 / 启用分享
  if (pathname === '/api/share/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    const data = await syncRequest('POST', '/api/shares/toggle', { id: String(body.id || '').trim(), disabled: !!body.disabled });
    return sendJson(res, 200, data);
  }
  // 修改查看密码（加密模式下同步重建加密 blob，旧 blob 与新口令不匹配必须换新）
  if (pathname === '/api/share/password' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').trim();
    const password = String(body.password || '').trim();
    let extra = {};
    if ((config.cloud || {}).encrypt) {
      const list = await syncRequest('GET', '/api/shares');
      const target = (list.shares || []).find((x) => x.id === id);
      if (!target) return sendJson(res, 404, { ok: false, error: '分享不存在' });
      extra = buildShareBlob(target.paths || [], password);
    }
    const data = await syncRequest('POST', '/api/shares/password', { id, password, ...extra });
    if (extra.salt && !data.enc) {
      throw new Error('云端同步服务端版本过旧，不支持加密分享，请先升级 sync-server 后重试');
    }
    return sendJson(res, 200, { ok: true });
  }

  // 获取 AI 服务商可用模型列表
  if (pathname === '/api/ai/models' && req.method === 'GET') {
    const provider = (url.searchParams.get('provider') || config.ai?.provider || 'deepseek').trim();
    const baseUrl = url.searchParams.get('baseUrl') || config.ai?.baseUrl || AI_PROVIDER_DEFAULTS[provider]?.baseUrl || '';
    const apiKey = url.searchParams.get('apiKey') || config.ai?.apiKey || '';
    if (!baseUrl) return sendJson(res, 200, { models: [] });
    try {
      let models = [];
      if (provider === 'ollama') {
        // Ollama: GET /api/tags
        const ollamaUrl = baseUrl.replace(/\/+$/, '') + '/api/tags';
        const resp = await fetch(ollamaUrl, { signal: AbortSignal.timeout(8000) });
        if (resp.ok) {
          const data = await resp.json();
          models = (data.models || []).map((m) => ({ id: m.name, name: m.name }));
        }
      } else {
        // OpenAI 兼容: GET /v1/models
        const headers = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const modelsUrl = baseUrl.replace(/\/+$/, '') + '/v1/models';
        const resp = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
        if (resp.ok) {
          const data = await resp.json();
          models = (data.data || []).map((m) => ({ id: m.id, name: m.id }));
        }
      }
      return sendJson(res, 200, { models });
    } catch (err) {
      return sendJson(res, 200, { models: [], error: err.message });
    }
  }

  if (pathname === '/api/config' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.notesDirs && Array.isArray(body.notesDirs)) {
      // 验证所有目录存在
      for (const d of body.notesDirs) {
        if (d && !fs.existsSync(d)) throw new Error(`目录不存在: ${d}`);
      }
      config.notesDirs = body.notesDirs.filter(Boolean);
      config.notesDir = config.notesDirs[0] || '';
    } else if (body.notesDir) {
      if (!fs.existsSync(body.notesDir)) throw new Error(`目录不存在: ${body.notesDir}`);
      config.notesDir = body.notesDir;
      if (!config.notesDirs || !config.notesDirs.length) {
        config.notesDirs = [body.notesDir];
      } else {
        config.notesDirs[0] = body.notesDir;
      }
    }
    if (body.reviewDirs && Array.isArray(body.reviewDirs)) {
      // 验证所有目录存在
      for (const d of body.reviewDirs) {
        if (d && !fs.existsSync(d)) throw new Error(`目录不存在: ${d}`);
      }
      config.reviewDirs = body.reviewDirs.filter(Boolean);
    }
    if (body.port) config.port = body.port;
    if (body.host) config.host = body.host;
    if (typeof body.multiDirIndex === 'boolean') config.multiDirIndex = body.multiDirIndex;
    if (body.deepseek) config.deepseek = { ...config.deepseek, ...body.deepseek };
    if (body.ai) config.ai = { ...config.ai, ...body.ai };
    if (body.index) {
      config.index = { ...config.index, ...body.index };
      if (config.index.ignoreDirs && !config.index.ignoreDirs.includes('_attachments')) {
        config.index.ignoreDirs.push('_attachments');
      }
      if (config.index.ignoreDirs && !config.index.ignoreDirs.includes(SYNC_STATE_DIR)) {
        config.index.ignoreDirs.push(SYNC_STATE_DIR);
      }
    }
    if (body.attachments && typeof body.attachments === 'object') {
      config.attachments = { ...(config.attachments || {}), ...body.attachments };
      config.attachments.localizeRemoteImages = !!config.attachments.localizeRemoteImages;
    }
  if (body.auth && typeof body.auth === 'object') {
      if (typeof body.auth.enabled === 'boolean') config.auth.enabled = body.auth.enabled;
      if (typeof body.auth.password === 'string' && body.auth.password.trim()) config.auth.password = body.auth.password;
      if (body.auth.clearPassword === true) config.auth.password = '';
      if (config.auth.enabled && !String(config.auth.password || '')) {
        throw new Error('启用访问口令前请先设置口令');
      }
    }
    // 云端目录不写入用户配置的 notesDirs（由云端同步自动管理）
    config.notesDirs = (config.notesDirs || []).filter((d) => !isCloudPath(d));
    config.notesDir = config.notesDirs[0] || cloudDirPath();
    // 其它笔记目录存在性校验
    for (const d of config.notesDirs) {
      if (d && !fs.existsSync(d)) throw new Error(`目录不存在: ${d}`);
    }
    saveConfig({
      notesDir: config.notesDir,
      notesDirs: config.notesDirs,
      reviewDirs: config.reviewDirs,
      multiDirIndex: config.multiDirIndex,
      port: config.port,
      host: config.host,
      deepseek: config.deepseek,
      ai: config.ai,
      index: config.index,
      attachments: config.attachments,
      auth: config.auth,
    });
    await rebuildIndexerAsync();
    cloudSync.startTimer();
    return sendJson(res, 200, publicConfig());
  }

  // 索引状态（前端用于显示「正在加载文档索引…」提示）
  if (pathname === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      indexing,
      cacheReady: indexCacheReady,
      progress: indexer && indexer.progress ? indexer.progress : null,
      docs: indexer ? indexer.docs.size : 0,
      tokens: indexer ? indexer.index.size : 0,
    });
  }

  if (pathname === '/api/stats' && req.method === 'GET') {
    return sendJson(res, 200, { notesDir: config.notesDir, stats: indexer.stats() });
  }

  // v1.3: 获取笔记引用关系图
  if (pathname === '/api/links' && req.method === 'GET') {
    return sendJson(res, 200, indexer.getLinkGraph());
  }

  if (pathname === '/api/rescan' && req.method === 'POST') {
    const info = await rebuildIndexerAsync();
    return sendJson(res, 200, { ok: true, info });
  }

  if (pathname === '/api/tree' && req.method === 'GET') {
    // 支持多目录：为每个目录构建子树，合并为根节点（云端目录自动加入）
    const dirs = effectiveDirs();
    if (!dirs.length) {
      return sendJson(res, 200, { tree: { name: 'Cognote', relPath: '', type: 'dir', children: [], noteCount: 0 } });
    }
    if (dirs.length === 1) {
      const tree = await notesApi.buildTree(dirs[0], config.index.ignoreDirs);
      if (isCloudPath(dirs[0])) tree._cloud = true;
      return sendJson(res, 200, { tree });
    }
    // 多目录：每个目录作为根节点的子节点，用 _prefix 标记来源
    const root = { name: 'Cognote', relPath: '', type: 'dir', children: [], noteCount: 0 };
    for (const dir of dirs) {
      const subtree = await notesApi.buildTree(dir, config.index.ignoreDirs);
      const dirName = path.basename(dir);
      subtree.name = dirName;
      subtree._sourceDir = dir;
      subtree._cloud = isCloudPath(dir);
      // 用目录名作为唯一 relPath 前缀，所有子节点加上此前缀
      subtree._prefix = dirName;
      subtree.relPath = dirName;
      // 递归为所有子节点加上前缀
      const prefixChildren = (node, prefix) => {
        for (const c of node.children || []) {
          c.relPath = prefix ? prefix + '/' + c.relPath : c.relPath;
          if (c.children) prefixChildren(c, prefix);
        }
      };
      prefixChildren(subtree, dirName);
      root.children.push(subtree);
      root.noteCount += subtree.noteCount;
    }
    return sendJson(res, 200, { tree: root });
  }

  if (pathname === '/api/search' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    if (!q.trim()) return sendJson(res, 200, { query: q, total: 0, results: [], indexing });
    return sendJson(res, 200, { ...search.query(q), indexing });
  }

  if (pathname === '/api/note' && req.method === 'GET') {
    const rel = url.searchParams.get('rel');
    const dir = url.searchParams.get('dir'); // 可选：指定笔记目录
    if (!rel) throw new Error('缺少 rel 参数');
    // 多目录模式：用指定目录，否则用 notesDir
    const noteDir = resolveNoteDir(dir);
    const { content, size, mtimeMs } = await readNotePlain(noteDir, rel);
    const doc = indexer.get(indexer.keyFor(noteDir, rel));
    return sendJson(res, 200, {
      relPath: notesApi.toPosix(rel),
      content,
      size,
      mtimeMs,
      meta: doc ? { title: doc.title, tags: doc.tags, headings: doc.headings } : null,
    });
  }

  // ---------- 远程图片本地化（可选） ----------
  // 本地笔记：存到本地 DATA_DIR/_localized_assets（不在笔记索引目录内）。
  // 云端同步笔记（方案2）：上传到 sync-server 资产存储，笔记引用 /api/cloud-asset?name=...，
  // 其他设备只同步笔记，按需通过本服务代理拉取并缓存（支持云端E2EE解密）。
  const LOCAL_ASSET_DIRNAME = '_localized_assets';
  const CLOUD_ASSET_CACHE_DIRNAME = '_cloud_assets_cache';
  function localAssetDir() {
    const dir = path.join(DATA_DIR, LOCAL_ASSET_DIRNAME);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return dir;
  }
  function localAssetUrl(filename) {
    return '/api/file?rel=' + encodeURIComponent(LOCAL_ASSET_DIRNAME + '/' + filename) + '&asset=local';
  }
  function isLocalAssetRel(rel) {
    const p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return p === LOCAL_ASSET_DIRNAME || p.startsWith(LOCAL_ASSET_DIRNAME + '/');
  }
  function resolveLocalAssetAbs(rel) {
    const p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!isLocalAssetRel(p)) return null;
    const name = path.posix.basename(p);
    if (!name || name === '.' || name === '..') return null;
    return path.join(localAssetDir(), name);
  }

  function cloudAssetCacheDir() {
    const dir = path.join(DATA_DIR, CLOUD_ASSET_CACHE_DIRNAME);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return dir;
  }
  function safeAssetName(name) {
    const n = String(name || '').trim();
    if (!n || n.length > 200) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)) return null;
    if (n.includes('..')) return null;
    return n;
  }
  function cloudAssetUrl(name) {
    return '/api/cloud-asset?name=' + encodeURIComponent(name);
  }
  function cloudAssetCachePath(name) {
    const n = safeAssetName(name);
    if (!n) return null;
    return path.join(cloudAssetCacheDir(), n);
  }

  async function uploadCloudAsset(name, buf) {
    const base = cloudApiBase();
    const token = String((config.cloud && config.cloud.token) || '').trim();
    if (!base || !token) throw new Error('云端同步未配置，无法上传云端图片资产');
    const resp = await fetch(base + '/api/asset', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify({ name, content: Buffer.from(buf).toString('base64') }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + resp.status));
    return data;
  }

  async function fetchCloudAssetBuf(name) {
    const base = cloudApiBase();
    const token = String((config.cloud && config.cloud.token) || '').trim();
    if (!base || !token) throw new Error('云端同步未配置，无法读取云端图片资产');
    const resp = await fetch(base + '/api/asset?name=' + encodeURIComponent(name), {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + token },
      signal: AbortSignal.timeout(30000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false || !data.content) throw new Error(data.error || ('HTTP ' + resp.status));
    const buf = Buffer.from(String(data.content), 'base64');
    if (!buf.length) throw new Error('云端资产为空');
    // 兼容云端E2EE：资产内容可能是密文（AAD=name）
    if (e2ee.isEncrypted(buf)) {
      const key = cloudPassKey();
      if (!key) throw new Error('云端资产已加密，但未设置加密口令');
      return e2ee.decrypt(key, buf, name);
    }
    return buf;
  }

  function remoteImageExt(urlStr, contentType) {
    const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
    const byCt = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg', 'image/avif': '.avif', 'image/bmp': '.bmp' };
    if (byCt[ct]) return byCt[ct];
    try {
      const u = new URL(urlStr);
      const m = (u.pathname || '').toLowerCase().match(/\.(jpe?g|png|gif|webp|svg|avif|bmp)$/);
      if (m) return m[0] === '.jpeg' ? '.jpg' : m[0];
    } catch { /* ignore */ }
    return '.img';
  }

  async function downloadRemoteImage(urlStr) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const resp = await fetch(urlStr, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'Cognote/1.0 (+local image cache)' },
      });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const ct = String(resp.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.startsWith('image/')) throw new Error('not-image:' + ct);
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      if (!buf.length) throw new Error('empty');
      if (buf.length > 10 * 1024 * 1024) throw new Error('too-large');
      return { buf, contentType: ct };
    } finally {
      clearTimeout(timer);
    }
  }

  async function localizeRemoteImagesInContent(noteDir, _relPath, content) {
    if (!config.attachments?.localizeRemoteImages) return { content, changed: 0 };
    if (typeof content !== 'string' || !content) return { content, changed: 0 };
    if (!/https?:\/\//i.test(content)) return { content, changed: 0 };

    const useCloudAsset = !!(noteDir && isCloudPath(noteDir) && cloudConfigured());
    const assetDir = localAssetDir();
    const cache = new Map(); // url -> local markdown url
    let changed = 0;

    async function localize(urlStr) {
      if (cache.has(urlStr)) return cache.get(urlStr);
      const safe = String(urlStr || '').trim();
      if (!/^https?:\/\//i.test(safe)) { cache.set(urlStr, null); return null; }
      if (/^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(safe)) { cache.set(urlStr, null); return null; }
      try {
        const { buf, contentType } = await downloadRemoteImage(safe);
        const ext = remoteImageExt(safe, contentType);
        const hash = crypto.createHash('sha1').update(safe).digest('hex').slice(0, 16);
        const filename = `remote-${hash}${ext}`;

        if (useCloudAsset) {
          // 方案2：云端笔记图片上传到 sync-server 资产存储；笔记只保留云端资产引用。
          // 其他设备同步笔记后按需通过 /api/cloud-asset 拉取并缓存。
          let uploadBuf = buf;
          if (config.cloud && config.cloud.encrypt) {
            const key = cloudPassKey();
            if (!key) throw new Error('云端加密已开启，但未设置加密口令，无法上传图片资产');
            uploadBuf = e2ee.encrypt(key, buf, filename); // AAD=filename
          }
          await uploadCloudAsset(filename, uploadBuf);
          // 本机也写一份缓存，避免刚保存后立刻再走网络
          const cachePath = cloudAssetCachePath(filename);
          if (cachePath && !fs.existsSync(cachePath)) {
            try { await fsp.writeFile(cachePath, buf); } catch {}
          }
          const localUrl = cloudAssetUrl(filename);
          cache.set(urlStr, localUrl);
          return localUrl;
        }

        // 本地/未配置云端：落到本地不索引目录
        const abs = path.join(assetDir, filename);
        if (!fs.existsSync(abs)) {
          await fsp.writeFile(abs, buf);
        }
        const localUrl = localAssetUrl(filename);
        cache.set(urlStr, localUrl);
        return localUrl;
      } catch (e) {
        console.warn('[Cognote] 远程图片本地化失败:', safe, e.message);
        cache.set(urlStr, null);
        return null;
      }
    }

    // markdown images
    const mdMatches = [...content.matchAll(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)(\s+["'][^"']*["'])?\)/g)];
    let out = content;
    for (const m of mdMatches) {
      const full = m[0];
      const alt = m[1] || '';
      const urlStr = m[2];
      const title = m[3] || '';
      const localUrl = await localize(urlStr);
      if (localUrl) {
        const rep = `![${alt}](${localUrl}${title})`;
        if (rep !== full) { out = out.split(full).join(rep); changed++; }
      }
    }

    // html <img src="http...">
    const htmlMatches = [...out.matchAll(/(<img\b[^>]*?\bsrc\s*=\s*["'])(https?:\/\/[^"']+)(["'][^>]*>)/gi)];
    for (const m of htmlMatches) {
      const full = m[0];
      const prefix = m[1];
      const urlStr = m[2];
      const suffix = m[3];
      const localUrl = await localize(urlStr);
      if (localUrl) {
        const rep = `${prefix}${localUrl}${suffix}`;
        if (rep !== full) { out = out.split(full).join(rep); changed++; }
      }
    }

    return { content: out, changed };
  }
if (pathname === '/api/note' && (req.method === 'PUT' || req.method === 'POST')) {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    if (typeof body.content !== 'string') throw new Error('缺少 content');
    const noteDir = resolveNoteDir(body.dir);
    // 保存时规范化（明文阶段，在图片本地化/加密/云同步之前）；幂等，已规范化的笔记不再产生 diff
    let content = normalizeMarkdownSource(body.content);
    let localized = 0;
    try {
      const loc = await localizeRemoteImagesInContent(noteDir, body.rel, content);
      content = loc.content;
      localized = loc.changed || 0;
    } catch (e) {
      console.warn('[Cognote] 图片本地化跳过:', e.message);
    }
    await writeNotePlain(noteDir, body.rel, content);
    indexer.add(path.join(noteDir, notesApi.fromPosix(body.rel)));
    scheduleIndexSave();
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true, relPath: notesApi.toPosix(body.rel), content, localized });
  }

  
// ---------- draw.io 原生文件（.drawio / .draw.io）读写 ----------
  // 只允许这两种后缀，避免变成任意文件写入接口
  const DRAWIO_FILE_RE = /\.(drawio|draw\.io)$/i;
  if (pathname === '/api/drawio' && req.method === 'GET') {
    const rel = url.searchParams.get('rel');
    const dir = url.searchParams.get('dir');
    if (!rel) throw new Error('缺少 rel 参数');
    if (!DRAWIO_FILE_RE.test(rel)) throw new Error('不是 draw.io 文件: ' + rel);
    let fileDir = resolveNoteDir(dir);
    let abs = notesApi.safeResolve(fileDir, rel);
    if ((!fs.existsSync(abs) || !fs.statSync(abs).isFile()) && cloudEnabled() && !isCloudPath(fileDir)) {
      const cloudAbs = notesApi.safeResolve(cloudDirPath(), rel);
      if (fs.existsSync(cloudAbs) && fs.statSync(cloudAbs).isFile()) {
        fileDir = cloudDirPath();
        abs = cloudAbs;
      }
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('文件不存在: ' + rel);
    const st = fs.statSync(abs);
    if (st.size > 8 * 1024 * 1024) throw new Error('draw.io 文件过大（>8MB）');
    const buf = await fsp.readFile(abs);
    const content = decodeLocalBuf(abs, buf).toString('utf8');
    return sendJson(res, 200, { relPath: notesApi.toPosix(rel), content, size: st.size, mtimeMs: st.mtimeMs });
  }

  if (pathname === '/api/drawio' && (req.method === 'PUT' || req.method === 'POST')) {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    if (!DRAWIO_FILE_RE.test(body.rel)) throw new Error('不是 draw.io 文件: ' + body.rel);
    if (typeof body.content !== 'string') throw new Error('缺少 content');
    if (body.content.length > 16 * 1024 * 1024) throw new Error('内容过大（>16MB）');
    const noteDir = resolveNoteDir(body.dir);
    const abs = notesApi.safeResolve(noteDir, body.rel);
    await writeLocalPlain(abs, body.content);
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true, relPath: notesApi.toPosix(body.rel) });
  }

  if (pathname === '/api/note/move' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.from || !body.to) throw new Error('缺少 from/to');
    const noteDir = resolveNoteDir(body.dir);
    // 移动前记录旧的子笔记相对路径，用于移动后重建索引
    const fromBase = String(body.from).replace(/\.[mM][dD]$/, '');
    const toBase = String(body.to).replace(/\.[mM][dD]$/, '');
    const hadSub = fs.existsSync(path.join(noteDir, notesApi.fromPosix(fromBase)));
    const oldSubRels = hadSub ? await notesApi.walkMdRel(noteDir, fromBase) : [];
    const r = await notesApi.moveNote(noteDir, body.from, body.to);
    if (hadSub) {
      indexer.remove(path.join(noteDir, notesApi.fromPosix(r.from)));
      for (const rel of oldSubRels) indexer.remove(path.join(noteDir, notesApi.fromPosix(fromBase + '/' + rel)));
      indexer.add(path.join(noteDir, notesApi.fromPosix(r.to)));
      const newSubRels = await notesApi.walkMdRel(noteDir, toBase);
      for (const rel of newSubRels) indexer.add(path.join(noteDir, notesApi.fromPosix(toBase + '/' + rel)));
    } else {
      indexer.rename(indexer.keyFor(noteDir, body.from), path.join(noteDir, notesApi.fromPosix(body.to)));
    }
    scheduleIndexSave();
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true, ...r });
  }

  if (pathname === '/api/note/delete' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    const noteDir = resolveNoteDir(body.dir);
    const rel = notesApi.toPosix(body.rel);
    const base = rel.replace(/\.[mM][dD]$/, '');
    const hadSub = fs.existsSync(path.join(noteDir, notesApi.fromPosix(base)));
    const oldSubRels = hadSub ? await notesApi.walkMdRel(noteDir, base) : [];
    await notesApi.deleteNote(noteDir, body.rel);
    indexer.remove(path.join(noteDir, notesApi.fromPosix(rel)));
    if (hadSub) {
      for (const r of oldSubRels) indexer.remove(path.join(noteDir, notesApi.fromPosix(base + '/' + r)));
    }
    scheduleIndexSave();
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/folder' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少路径');
    const noteDir = resolveNoteDir(body.dir);
    const abs = notesApi.safeResolve(noteDir, body.rel);
    await fsp.mkdir(abs, { recursive: true });
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true, rel: notesApi.toPosix(body.rel) });
  }

  if (pathname === '/api/folder' && req.method === 'DELETE') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少路径');
    const noteDir = resolveNoteDir(body.dir);
    const abs = notesApi.safeResolve(noteDir, body.rel);
    if (abs === path.resolve(noteDir)) throw new Error('不能删除根目录');
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('目录不存在: ' + body.rel);
    // 拒绝删除「子笔记目录」（同目录下存在同名 .md）
    if (fs.existsSync(path.join(path.dirname(abs), path.basename(abs) + '.md'))) {
      throw new Error('该目录是子笔记目录，请删除对应笔记');
    }
    const entries = await fsp.readdir(abs);
    if (entries.length) throw new Error('目录非空（' + entries.length + ' 项），仅允许删除空目录');
    await fsp.rmdir(abs);
    touchCloud(noteDir);
    return sendJson(res, 200, { ok: true, rel: notesApi.toPosix(body.rel) });
  }

  if (pathname === '/api/attachment' && req.method === 'DELETE') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    const rel = body.rel.replace(/\\/g, '/');
    if (!rel.startsWith('_attachments/')) throw new Error('只能删除 _attachments 目录下的文件');
    if (rel.includes('..')) throw new Error('路径不合法');
    let abs = notesApi.safeResolve(config.notesDir, rel);
    if (!fs.existsSync(abs) && cloudEnabled()) {
      const cloudAbs = notesApi.safeResolve(cloudDirPath(), rel);
      if (fs.existsSync(cloudAbs)) abs = cloudAbs;
    }
    try { await fsp.unlink(abs); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    touchCloud(path.dirname(abs));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/cloud-asset' && req.method === 'GET') {
    const name = safeAssetName(url.searchParams.get('name'));
    if (!name) throw new Error('非法资产名');
    const cachePath = cloudAssetCachePath(name);
    let buf = null;
    if (cachePath && fs.existsSync(cachePath)) {
      try { buf = await fsp.readFile(cachePath); } catch { buf = null; }
    }
    if (!buf) {
      buf = await fetchCloudAssetBuf(name);
      if (cachePath) {
        try { await fsp.writeFile(cachePath, buf); } catch {}
      }
    }
    const ext = path.extname(name).toLowerCase();
    const mime = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp',
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=31536000' });
    res.end(buf);
    return;
  }

  if (pathname === '/api/file' && req.method === 'GET') {
    const rel = url.searchParams.get('rel');
    const dir = url.searchParams.get('dir');
    const asset = url.searchParams.get('asset');
    if (!rel) throw new Error('缺少 rel 参数');
    let abs = null;
    let fileDir = dir && fs.existsSync(dir) ? dir : config.notesDir;
    // 本地化图片默认存放在 DATA_DIR/_localized_assets（不被索引），云端笔记也从本地加载
    const localAssetAbs = (asset === 'local' || isLocalAssetRel(rel)) ? resolveLocalAssetAbs(rel) : null;
    if (localAssetAbs) {
      abs = localAssetAbs;
      fileDir = DATA_DIR;
    } else {
      abs = notesApi.safeResolve(fileDir, rel);
      // 附件回退：云端笔记的图片/附件存放在云端目录，主目录找不到时尝试云端目录
      if ((!fs.existsSync(abs) || !fs.statSync(abs).isFile()) && cloudEnabled() && !isCloudPath(fileDir)) {
        const cloudAbs = notesApi.safeResolve(cloudDirPath(), rel);
        if (fs.existsSync(cloudAbs) && fs.statSync(cloudAbs).isFile()) {
          fileDir = cloudDirPath();
          abs = cloudAbs;
        }
      }
    }
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('文件不存在: ' + rel);
    const ext = path.extname(abs).toLowerCase();
    const mime = {
      '.pdf': 'application/pdf',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.drawio': 'application/xml; charset=utf-8',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.js': 'text/javascript; charset=utf-8',
      '.jsx': 'text/javascript; charset=utf-8',
      '.ts': 'text/typescript; charset=utf-8',
      '.tsx': 'text/typescript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.cjs': 'text/javascript; charset=utf-8',
      '.py': 'text/x-python; charset=utf-8',
      '.c': 'text/x-c; charset=utf-8',
      '.cpp': 'text/x-c++; charset=utf-8',
      '.h': 'text/x-c; charset=utf-8',
      '.hpp': 'text/x-c++; charset=utf-8',
      '.java': 'text/x-java; charset=utf-8',
      '.go': 'text/x-go; charset=utf-8',
      '.rs': 'text/x-rust; charset=utf-8',
      '.sh': 'text/x-shellscript; charset=utf-8',
      '.bash': 'text/x-shellscript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.yaml': 'text/yaml; charset=utf-8',
      '.yml': 'text/yaml; charset=utf-8',
      '.toml': 'text/plain; charset=utf-8',
      '.xml': 'application/xml; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.htm': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.scss': 'text/x-scss; charset=utf-8',
      '.less': 'text/x-less; charset=utf-8',
      '.sql': 'text/x-sql; charset=utf-8',
      '.csv': 'text/csv; charset=utf-8',
      '.log': 'text/plain; charset=utf-8',
      '.rb': 'text/x-ruby; charset=utf-8',
      '.php': 'text/x-php; charset=utf-8',
      '.swift': 'text/x-swift; charset=utf-8',
      '.kt': 'text/x-kotlin; charset=utf-8',
      '.scala': 'text/x-scala; charset=utf-8',
      '.lua': 'text/x-lua; charset=utf-8',
      '.r': 'text/x-r; charset=utf-8',
      '.pl': 'text/x-perl; charset=utf-8',
      '.hs': 'text/x-haskell; charset=utf-8',
      '.vue': 'text/html; charset=utf-8',
      '.svelte': 'text/html; charset=utf-8',
      '.proto': 'text/plain; charset=utf-8',
      '.graphql': 'text/plain; charset=utf-8',
      '.tf': 'text/x-hcl; charset=utf-8',
      '.hcl': 'text/x-hcl; charset=utf-8',
      '.ini': 'text/plain; charset=utf-8',
      '.cfg': 'text/plain; charset=utf-8',
      '.conf': 'text/plain; charset=utf-8',
      '.properties': 'text/plain; charset=utf-8',
      '.gradle': 'text/plain; charset=utf-8',
      '.cmake': 'text/plain; charset=utf-8',
    }[/\.(drawio|draw\.io)$/i.test(abs) ? '.drawio' : ext] || 'application/octet-stream';
    try {
      // 云同步目录可能是本地加密文件：需透明解密后再返回
      if (isCloudPath(abs)) {
        const buf = await fsp.readFile(abs);
        const plain = decodeLocalBuf(abs, buf);
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': plain.length });
        res.end(plain);
        return;
      }
      res.writeHead(200, { 'Content-Type': mime });
      const stream = fs.createReadStream(abs);
      stream.on('error', (err) => {
        console.error(`[Cognote] 文件读取失败: ${abs} - ${err.message}`);
        const friendly = ['ETIMEDOUT', 'EIO', 'ENETDOWN', 'ENETUNREACH'].includes(err.code)
          ? '文件内容未下载到本地（云同步未就绪），请打开飞牛同步或检查 NAS 连接后重试'
          : '文件读取失败: ' + err.message;
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(friendly);
        } else {
          stream.destroy();
        }
      });
      stream.pipe(res);
      return;
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/加密口令/.test(msg)) return sendJson(res, 400, { ok: false, error: msg });
      if (!res.headersSent) return sendJson(res, 500, { ok: false, error: '文件读取失败: ' + msg });
    }
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      throw new Error('Content-Type 必须是 multipart/form-data');
    }
    const boundary = contentType.split('boundary=')[1];
    if (!boundary) throw new Error('缺少 boundary');
    let uploadDirField = '';

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);

    // 用 boundary 切割 parts
    const boundaryBuf = Buffer.from('--' + boundary, 'utf-8');
    const parts = [];
    let start = 0;
    while (true) {
      const idx = buffer.indexOf(boundaryBuf, start);
      if (idx === -1) break;
      if (start > 0) {
        // 去掉前导 \r\n
        const partStart = start + 2;
        const partEnd = idx - 2; // 去掉尾部 \r\n
        if (partEnd > partStart) {
          parts.push(buffer.slice(partStart, partEnd));
        }
      }
      start = idx + boundaryBuf.length;
    }

    for (const partBuf of parts) {
      // 找 header 和 body 的分隔
      const headerEnd = partBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;
      const headerStr = partBuf.slice(0, headerEnd).toString('utf-8');
      // 普通表单字段：dir 用于指定附件归属的笔记目录（云端笔记上传到云端目录）
      const nameMatch = headerStr.match(/\bname="([^"]*)"/);
      const hasFilename = /filename="([^"]*)"/.test(headerStr);
      if (!hasFilename && nameMatch && nameMatch[1] === 'dir') {
        uploadDirField = partBuf.slice(headerEnd + 4).toString('utf-8').trim();
      }
    }

    for (const partBuf of parts) {
      // 找 header 和 body 的分隔
      const headerEnd = partBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;
      const headerStr = partBuf.slice(0, headerEnd).toString('utf-8');
      const body = partBuf.slice(headerEnd + 4);

      const filenameMatch = headerStr.match(/filename="([^"]*)"/);
      if (!filenameMatch || !filenameMatch[1]) continue;

      // 解码原始文件名（RFC 5987 编码）
      let originalName = filenameMatch[1];
      const rfc5987Match = headerStr.match(/filename\*=UTF-8''(.+?)(?=\s*;|$)/i);
      if (rfc5987Match) {
        originalName = decodeURIComponent(rfc5987Match[1]);
      }

      const ext = path.extname(originalName).toLowerCase();
      const allowedExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf', '.txt', '.md', '.zip', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'];
      if (!allowedExts.includes(ext)) {
        throw new Error('不支持的文件类型: ' + ext);
      }

      const timestamp = Date.now();
      const safeName = path.basename(originalName, ext).replace(/[\\/:*?"<>|]/g, '_').slice(0, 50);
      const filename = safeName + '_' + timestamp + ext;
      const relPath = '_attachments/' + filename;
      // 云端笔记的附件存到云端目录（随笔记一起同步到服务器）
      const baseDir = uploadDirField && isCloudPath(uploadDirField) ? cloudDirPath() : config.notesDir;
      const abs = notesApi.safeResolve(baseDir, relPath);
      await writeLocalPlain(abs, body);
      touchCloud(baseDir);

      return sendJson(res, 200, {
        ok: true,
        url: '/api/file?rel=' + encodeURIComponent(relPath),
        filename: originalName,
      });
    }
    throw new Error('未找到有效文件');
  }

  if (pathname === '/api/reveal' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少路径');
    const fileDir = body.dir && fs.existsSync(body.dir) ? body.dir : config.notesDir;
    const abs = notesApi.safeResolve(fileDir, body.rel);
    if (!fs.existsSync(abs)) throw new Error('路径不存在: ' + body.rel);
    revealInExplorer(abs);
    return sendJson(res, 200, { ok: true });
  }

  // ---------- AI ----------
  if (pathname === '/api/ai/status' && req.method === 'GET') {
    const provider = config.ai?.provider || 'deepseek';
    return sendJson(res, 200, { configured: ai.isConfigured(), provider, model: config.ai?.model || config.deepseek.model });
  }

  if (pathname === '/api/classify' && req.method === 'POST') {
    const body = await readBody(req);
    const doc = ensureDoc(body.rel);
    const result = await ai.classifyNote(doc);
    return sendJson(res, 200, { ok: true, relPath: doc.relPath, ...result });
  }

  // v1.2: 批量归类分析
  if (pathname === '/api/batch-classify' && req.method === 'POST') {
    const docs = [...indexer.docs.values()];
    if (!docs.length) throw new Error('Cognote 中没有笔记');
    const maxNotes = Math.min(docs.length, body.maxNotes || 100);
    const picked = docs.slice(0, maxNotes);
    for (const d of picked) indexer.ensureBody(d.relPath);
    const results = await ai.batchClassify(picked);
    // 生成 Markdown 报告
    let report = '# 批量归类建议报告\n\n';
    report += `分析了 ${results.length} 篇笔记的分类建议。\n\n`;
    report += '| 原路径 | 建议分类 | 建议标签 | 理由 |\n|--------|----------|----------|------|\n';
    for (const r of results) {
      report += `| ${r.relPath || ''} | ${r.suggestedCategory || ''} | ${(r.suggestedTags || []).join(', ')} | ${r.reason || ''} |\n`;
    }
    return sendJson(res, 200, { ok: true, count: results.length, results, report });
  }

  if (pathname === '/api/expand' && req.method === 'POST') {
    const body = await readBody(req);
    const doc = ensureDoc(body.rel);
    const markdown = await ai.expandNote(doc, body.prompt);
    return sendJson(res, 200, { ok: true, relPath: doc.relPath, markdown });
  }

  if (pathname === '/api/summarize' && req.method === 'POST') {
    const body = await readBody(req);
    const doc = ensureDoc(body.rel);
    const markdown = await ai.summarize(doc);
    return sendJson(res, 200, { ok: true, relPath: doc.relPath, markdown });
  }

  if (pathname === '/api/quiz' && req.method === 'POST') {
    const body = await readBody(req);
    const rels = body.rels || [];
    const docs = rels.map((r) => indexer.get(toIndexKey(r))).filter(Boolean);
    if (!docs.length) throw new Error('请先选择包含笔记的分类');
    for (const d of docs) indexer.ensureBody(d.relPath);
    const markdown = await ai.quiz(docs, { count: body.count || 5 });
    return sendJson(res, 200, { ok: true, markdown });
  }

  if (pathname === '/api/ask' && req.method === 'POST') {
    const body = await readBody(req);
    const rels = body.rels || [];
    const docs = rels.map((r) => indexer.get(toIndexKey(r))).filter(Boolean);
    if (!docs.length) throw new Error('没有可参考的笔记');
    if (!body.question?.trim()) throw new Error('问题不能为空');
    for (const d of docs) indexer.ensureBody(d.relPath);
    const answer = await ai.quickChat(docs, body.question);
    return sendJson(res, 200, { ok: true, answer });
  }

  // 选区 AI 助手（编辑器右键菜单）：解释与扩展 / 改写润色
  if (pathname === '/api/ai/assist' && req.method === 'POST') {
    const body = await readBody(req);
    const text = String(body.text || '').trim();
    if (!text) throw new Error('未选择任何内容');
    if (text.length > 6000) throw new Error('选中内容过长（最多 6000 字）');
    const action = body.action === 'rewrite' ? 'rewrite' : 'explain';
    const content = await ai.assistSelection(action, text, {
      title: String(body.title || '').slice(0, 200),
      instruction: String(body.instruction || '').slice(0, 500),
    });
    return sendJson(res, 200, { ok: true, content });
  }

  // v1.4: 复习计划
  if (pathname === '/api/review/due' && req.method === 'GET') {
    const allRels = [...indexer.docs.keys()];
    // 根据 reviewDirs 配置过滤笔记
    const reviewDirs = config.reviewDirs || [];
    let filteredRels = allRels;
    if (reviewDirs.length > 0) {
      // 如果配置了 reviewDirs，只包含这些目录下的笔记（兼容绝对路径与相对路径写法）
      const trimEnd = (s) => s.replace(/[\\/]+$/, '');
      filteredRels = allRels.filter((rel) => {
        const abs = indexer.absFor(rel);
        return reviewDirs.some((dir) => {
          const d = String(dir);
          return abs === d || abs.startsWith(trimEnd(d) + path.sep) || rel === d || rel.startsWith(trimEnd(d) + '/');
        });
      });
    }
    const due = review.getDueNotes(filteredRels);
    const stats = review.getStats(filteredRels);
    const items = due.map((d) => {
      const doc = indexer.get(d.relPath);
      return { relPath: d.relPath, title: doc?.title || d.relPath, tags: doc?.tags || [], isNew: d.isNew, isDue: d.isDue, nextReview: d.state.nextReview, interval: d.state.interval };
    });
    return sendJson(res, 200, { ok: true, stats, items });
  }

  if (pathname === '/api/review/mark' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    const quality = Math.max(0, Math.min(5, parseInt(body.quality) || 3));
    const state = review.markReviewed(toIndexKey(body.rel), quality);
    return sendJson(res, 200, { ok: true, state });
  }

  // v1.4: 加入复习计划
  if (pathname === '/api/review/enroll' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    const rel = toIndexKey(body.rel);
    const state = review.enrollNote(rel);
    return sendJson(res, 200, { ok: true, state });
  }

  // v1.4: 移出复习计划
  if (pathname === '/api/review/unenroll' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.rel) throw new Error('缺少 rel');
    const rel = toIndexKey(body.rel);
    const state = review.unenrollNote(rel);
    return sendJson(res, 200, { ok: true, state });
  }

  // v1.4: 检查笔记是否在复习计划中
  if (pathname === '/api/review/status' && req.method === 'GET') {
    const rel = url.searchParams.get('rel');
    if (!rel) throw new Error('缺少 rel 参数');
    const enrolled = review.isEnrolled(toIndexKey(rel));
    return sendJson(res, 200, { ok: true, enrolled });
  }

  // v1.4: 获取复习目录配置
  if (pathname === '/api/review/config' && req.method === 'GET') {
    const reviewDirs = config.reviewDirs || [];
    return sendJson(res, 200, { ok: true, reviewDirs });
  }

  // v1.4: 保存复习目录配置
  if (pathname === '/api/review/config' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.reviewDirs && Array.isArray(body.reviewDirs)) {
      // 验证所有目录存在
      for (const d of body.reviewDirs) {
        if (d && !fs.existsSync(d)) throw new Error(`目录不存在: ${d}`);
      }
      config.reviewDirs = body.reviewDirs.filter(Boolean);
      saveConfig({ reviewDirs: config.reviewDirs });
    }
    return sendJson(res, 200, { ok: true, reviewDirs: config.reviewDirs });
  }

  // ---------- 自动更新：检查 ----------
  if (pathname === '/api/update/check' && req.method === 'GET') {
    const source = installSource();
    const base = { ok: true, current: APP_VERSION, source };
    if (source !== 'portable') {
      // pkg 单文件 / git 源码：不走在线覆盖，给出对应提示
      return sendJson(res, 200, { ...base, updateAvailable: false, latest: null });
    }
    let m;
    try {
      m = await fetchManifest();
    } catch (e) {
      return sendJson(res, 200, { ...base, updateAvailable: false, latest: null, error: '更新源不可达: ' + e.message });
    }
    const latest = String(m.version || '');
    const au = m.appUpdate || {};
    const available = isNewer(latest, APP_VERSION) && !!au.url && !!au.sha256;
    return sendJson(res, 200, {
      ...base,
      latest,
      updateAvailable: available,
      notes: m.notes || '',
      publishedAt: m.publishedAt || '',
      pkg: available ? { url: au.url, size: au.size || 0, sha256: au.sha256 } : null,
    });
  }

  // ---------- 自动更新：执行（下载 → 校验 → 解压 → 交给更新器） ----------
  if (pathname === '/api/update/apply' && req.method === 'POST') {
    const source = installSource();
    if (source === 'pkg') throw new Error('单文件打包模式暂不支持在线更新，请到官网下载新版覆盖');
    if (source === 'desktop') throw new Error('桌面版请从官网下载新版安装包更新（自动更新将在后续版本提供）');
    if (source === 'git') throw new Error('源码安装（git clone）请在仓库目录执行 git pull 更新');
    if (updateState.running) throw new Error('已有更新在进行中，请稍候');
    updateState.running = true;
    try {
      const m = await fetchManifest();
      const latest = String(m.version || '');
      const au = m.appUpdate || {};
      if (!au.url || !au.sha256) throw new Error('更新源缺少下载信息（appUpdate）');
      if (!isNewer(latest, APP_VERSION)) throw new Error(`已是最新版本 (v${APP_VERSION})`);

      // 下载更新包（应用文件包，体积小）
      const res2 = await fetch(au.url, { signal: AbortSignal.timeout(120000) });
      if (!res2.ok) throw new Error('下载失败: HTTP ' + res2.status);
      const buf = Buffer.from(await res2.arrayBuffer());
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      if (sha !== au.sha256) throw new Error('更新包校验失败（SHA256 不匹配），已中止');

      // 解压到临时目录
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cognote-update-'));
      const zipPath = path.join(tmp, 'update.zip');
      fs.writeFileSync(zipPath, buf);
      const staging = path.join(tmp, 'staging');
      try {
        extractZip(zipPath, staging);
      } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error('更新包解压失败: ' + e.message);
      }
      // 包内可能带一层顶层目录（Cognote-AppUpdate-vX.Y.Z/），自动探测真实根
      let root = staging;
      if (!fs.existsSync(path.join(root, 'server.js'))) {
        const entries = fs.readdirSync(root).filter((n) => !n.startsWith('.'));
        if (entries.length === 1 && fs.statSync(path.join(root, entries[0])).isDirectory()) {
          root = path.join(root, entries[0]);
        }
      }

      // 包内容与版本双重校验
      const innerPkg = path.join(root, 'package.json');
      if (!fs.existsSync(path.join(root, 'server.js')) || !fs.existsSync(innerPkg)) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error('更新包内容异常（缺少 server.js / package.json）');
      }
      let innerVersion = '';
      try { innerVersion = JSON.parse(fs.readFileSync(innerPkg, 'utf8')).version || ''; } catch { /* 下面统一报错 */ }
      if (innerVersion !== latest) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error(`更新包版本 (${innerVersion || '?'}) 与更新源 (${latest}) 不一致，已中止`);
      }
      const selfUpdater = path.join(ROOT, 'scripts', 'self-update.js');
      if (!fs.existsSync(selfUpdater)) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error('缺少更新执行器 scripts/self-update.js（安装包可能不完整）');
      }

      // 交给更新器：它会等本进程退出后再覆盖文件并重启
      const args = JSON.stringify({
        parentPid: process.pid,
        appRoot: ROOT,
        staging: root,
        tmpDir: tmp,
        backup: path.join(ROOT, '.update-backup'),
        fromVersion: APP_VERSION,
        toVersion: latest,
        port: config.port,
      });
      const child = spawn(process.execPath, [selfUpdater, args], {
        detached: true, stdio: 'ignore', cwd: ROOT, windowsHide: true, env: process.env,
      });
      child.unref();
      console.log(`[Cognote] 更新器已启动: v${APP_VERSION} → v${latest} (pid=${child.pid})`);
      sendJson(res, 200, { ok: true, latest, message: `更新包就绪，服务即将重启升级到 v${latest}…` });
      // 响应已发出 → 本进程退出，交由更新器覆盖文件并重启（延迟确保响应刷出）
      setTimeout(() => process.exit(0), 800);
      return;
    } finally {
      updateState.running = false;
    }
  }

  // ---------- 自动更新：结果（前端轮询） ----------
  if (pathname === '/api/update/result' && req.method === 'GET') {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(ROOT, '.update-result.json'), 'utf8'));
      return sendJson(res, 200, { ok: true, result: r });
    } catch {
      return sendJson(res, 200, { ok: false, result: null });
    }
  }

  return null;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  try {
    // ---- 访问鉴权网关（auth.enabled 时生效）----
    if (authEnabled()) {
      const openPaths = new Set(['/login.html', '/manifest.webmanifest', '/sw.js', '/favicon.ico']);
      const openApi = new Set(['/api/login', '/api/auth', '/api/logout']);
      const authed = isAuthed(req);
      if (!authed) {
        if (pathname.startsWith('/api/') && !openApi.has(pathname)) {
          return sendJson(res, 401, { ok: false, error: '未登录', authRequired: true });
        }
        const wantsHtml = (req.headers.accept || '').includes('text/html');
        const isPublic = openPaths.has(pathname) || pathname.startsWith('/icons/');
        if (!pathname.startsWith('/api/') && !isPublic && (pathname === '/' || pathname === '/index.html' || wantsHtml)) {
          const loginHtml = path.join(ROOT, 'public', 'login.html');
          try {
            const data = fs.readFileSync(loginHtml);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(data);
          } catch {
            return notFound(res);
          }
        }
        if (!pathname.startsWith('/api/') && !isPublic) {
          return sendJson(res, 401, { ok: false, error: '未登录', authRequired: true });
        }
      } else if (pathname === '/login.html') {
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
    } else if (pathname === '/login.html') {
      // 未开启鉴权的实例（桌面/本地）：登录页无意义，直接回首页
      res.writeHead(302, { Location: '/' });
      return res.end();
    }

    if (pathname.startsWith('/api/')) {
      const handled = await handleApi(pathname, req, res, url);
      if (handled === null) return sendJson(res, 404, { ok: false, error: '接口不存在: ' + pathname });
      return;
    }
    await serveStatic(pathname, res);
  } catch (err) {
    const status = err.status || 500;
    sendJson(res, status, { ok: false, error: err.message || '服务器错误' });
  }
});

// 启动前只做轻量初始化；索引构建在端口监听后后台执行（见 startIndexingInBackground）
try {
  prepareIndexerLight();
} catch (err) {
  console.error(`[Cognote] 索引初始化失败: ${err.message}`);
  process.exit(1);
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"`
    : `xdg-open "${url}"`;
  exec(cmd, { windowsHide: true }, () => {});
}

function tryListen(port, attemptsLeft) {
  const server2 = server.listen(port, config.host);
  server2.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.log(`[Cognote] 端口 ${port} 被占用，尝试端口 ${port + 1} ...`);
      tryListen(port + 1, attemptsLeft - 1);
    } else {
      console.error(`[Cognote] 端口 ${port} 无法监听: ${err.message}`);
      process.exit(1);
    }
  });
  server2.once('listening', () => {
    config.port = server2.address().port;
    const url = `http://${config.host}:${config.port}`;
    console.log(`[Cognote] 已启动: ${url}`);
    console.log(`[Cognote] 笔记目录: ${config.notesDir || '(未设置)'}`);
    console.log(`[Cognote] 配置文件: ${CONFIG_PATH}`);
    console.log(`[Cognote] DeepSeek AI: ${ai.isConfigured() ? '已配置' : '未配置 (编辑 config.json 的 deepseek.apiKey)'}`);
    startIndexingInBackground();
    if (cloudEnabled()) {
      console.log(`[Cognote] 云端同步: ${config.cloud.url || '(未设置地址)'} → ${cloudDirPath()}`);
      cloudSync.startTimer();
      // 启动后稍候做一次增量同步（等文件系统/NAS 就绪）
      cloudSync.scheduleSoon(3000);
    } else {
      console.log('[Cognote] 云端同步: 未启用');
    }
    if (IS_PKG && !IS_DESKTOP && !process.env.COGNOTE_NO_BROWSER) {
      console.log('[Cognote] 打包模式：正在打开浏览器...');
      openBrowser(url);
    }
  });
}

tryListen(config.port, 20);

module.exports = server;