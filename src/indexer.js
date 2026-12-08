const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { tokenCountMap } = require('./tokenize');

const MD_RE = /\.md$/i;
// 索引缓存分片数：把倒排索引拆成多个小文件，启动时逐片加载、逐片让出事件循环，
// 避免一次性 JSON.parse 上百 MB 缓存把主线程卡住数秒。
const SHARD_COUNT = 32;
const DOC_SHARD_COUNT = 8;
// 支持索引的代码文件类型
const CODE_RE = /\.(js|jsx|ts|tsx|mjs|cjs|py|c|cpp|h|hpp|java|go|rs|sh|bash|zsh|json|yaml|yml|toml|xml|html|htm|css|scss|less|sql|csv|log|env|vue|svelte|rb|php|swift|kt|scala|lua|r|pl|ex|exs|erl|hs|ml|fs|clj|lisp|el|vim|proto|graphql|gql|tf|hcl|ini|cfg|conf|properties|gradle|cmake|makefile|mk)$/i;
const ALL_SUPPORTED_RE = /\.(md|pdf|txt|png|jpe?g|gif|webp|svg|docx?|xlsx?|pptx?|js|jsx|ts|tsx|mjs|cjs|py|c|cpp|h|hpp|java|go|rs|sh|bash|zsh|json|yaml|yml|toml|xml|html|htm|css|scss|less|sql|csv|log|env|gitignore|dockerignore|vue|svelte|rb|php|swift|kt|scala|lua|r|pl|ex|exs|erl|hs|ml|fs|clj|lisp|el|vim|proto|graphql|gql|tf|hcl|ini|cfg|conf|properties|gradle|cmake|makefile|mk)$/i;

const yieldNow = () => new Promise((resolve) => setImmediate(resolve));

// 索引分片文件路径：index.json → index.postings-0.json / index.docs-0.json
function shardPath(indexPath, shard) {
  const dir = path.dirname(indexPath);
  const base = path.basename(indexPath);
  const stem = base.toLowerCase().endsWith('.json') ? base.slice(0, -5) : base;
  return path.join(dir, stem + '.postings-' + shard + '.json');
}
function docShardPath(indexPath, shard) {
  const dir = path.dirname(indexPath);
  const base = path.basename(indexPath);
  const stem = base.toLowerCase().endsWith('.json') ? base.slice(0, -5) : base;
  return path.join(dir, stem + '.docs-' + shard + '.json');
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function shardOfToken(token) {
  return hashString(token) % SHARD_COUNT;
}

function docTokenSet(doc) {
  if (doc.tokens) return doc.tokens;
  const set = new Set();
  for (const map of [doc.titleT, doc.tagT, doc.headT, doc.bodyT]) {
    if (!map) continue;
    for (const tok of map.keys()) set.add(tok);
  }
  return set;
}

function parseFrontmatter(content) {
  const tags = [];
  let body = content;
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (m) {
    const fm = m[1];
    const tagsMatch = fm.match(/^tags:\s*\[?([^\]]*?)\]?$/m);
    if (tagsMatch) {
      tagsMatch[1]
        .split(/[,，\s]+/)
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean)
        .forEach((t) => tags.push(t));
    }
    body = content.slice(m[0].length);
  }
  return { tags, body };
}

function extractTitle(body, relPath) {
  const m = body.match(/^\s*#{1,6}\s+(.+)$/m);
  if (m) return m[1].trim().replace(/[#*_`]/g, '').trim();
  const base = path.basename(relPath, '.md');
  return base;
}

// 内联 base64（drawio 导图 / 粘贴图片）会污染索引词元、搜索摘要与 AI 上下文：
// 索引时把 data: 图片替换为占位文本（原始 content 保持不变）
function stripInlineBase64(text) {
  if (!text || text.indexOf('data:') === -1) return text;
  return text
    .replace(/!\[([^\]]*)\]\(data:[^)]*\)(?:\{[^}]*\})?/g, '![$1](内联图片)')
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '内联数据');
}

function buildHeadings(body) {
  const headings = [];
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*(#{1,6})\s+(.+)$/);
    if (m) headings.push({ level: m[1].length, text: m[2].replace(/[#*_`]/g, '').trim() });
  }
  return headings;
}

// v1.3: 提取笔记中的内部链接（指向其他 .md 文件的链接）
function extractInternalLinks(body, currentRelPath) {
  const links = [];
  // 匹配 [text](path.md)、[text](path.md#锚点)、[text](<path.md>)、URL 编码路径
  const re = /\[[^\]]*\]\(\s*<?([^)>\s]+?\.md)(?:#[^)]*)?>?\s*\)/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    let target = m[1];
    try { target = decodeURIComponent(target); } catch { /* 保留原样 */ }
    target = target.trim();
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http(s): / data: 等外链
    // 解析相对路径（currentRelPath 已是索引 key，多目录模式下自带目录前缀）
    const currentDir = currentRelPath.includes('/') ? currentRelPath.replace(/\/[^/]*$/, '') : '';
    const resolved = currentDir ? currentDir + '/' + target : target;
    // 规范化路径（处理 ../）
    const parts = resolved.split('/');
    const stack = [];
    for (const p of parts) {
      if (p === '..') stack.pop();
      else if (p && p !== '.') stack.push(p);
    }
    const normalized = stack.join('/');
    if (normalized && normalized !== currentRelPath) {
      links.push(normalized);
    }
  }
  return [...new Set(links)];
}

class Indexer {
  constructor(notesDir, opts = {}) {
    this.notesDir = path.resolve(notesDir);
    // 实际参与索引的根目录（多目录索引开启时为全部目录，否则仅第一个）
    this.scope = Array.isArray(opts.scope) && opts.scope.length
      ? opts.scope.map((d) => path.resolve(d))
      : [this.notesDir];
    // 去掉被其他根目录包含的子目录，避免重复索引
    this.scope = this.scope.filter(
      (d, i, arr) => !arr.some((o, j) => j !== i && d.startsWith(o + path.sep))
    );
    if (!this.scope.length) this.scope = [this.notesDir];
    // 索引 key 是否带目录名前缀（与目录树 relPath 保持一致）
    this.prefixActive = this.scope.length > 1;
    this.ignoreDirs = new Set(opts.ignoreDirs || ['.git', 'node_modules', 'img', 'images', '.obsidian']);
    this.maxSizeBytes = (opts.maxFileSizeKb || 2048) * 1024;
    // 索引缓存文件（index.json / index.docs-*.json / index.postings-*.json）不能反过来被扫描
    this.indexPath = opts.indexPath ? path.resolve(opts.indexPath) : '';
    // 可选：读取文件后解码（用于云端目录本地加密透明解密）
    this.decodeFile = typeof opts.decodeFile === 'function' ? opts.decodeFile : ((abs, buf) => buf);
    this.docs = new Map();   // key -> doc
    this.index = new Map();  // token  -> Map(key -> {t,g,h,b})
    this.errors = [];
    this.progress = null;
  }

  // 索引 key <-> 绝对路径；不在索引范围内的文件返回 null（不参与索引）
  keyForAbs(absPath) {
    const norm = path.resolve(absPath);
    for (const dir of this.scope) {
      if (norm !== dir && norm.startsWith(dir + path.sep)) {
        const rel = path.relative(dir, norm).split(path.sep).join('/');
        return this.prefixActive ? path.basename(dir) + '/' + rel : rel;
      }
    }
    return null;
  }

  // (笔记目录, 相对路径) -> 索引 key
  keyFor(noteDir, relPath) {
    const rel = String(relPath || '').split(path.sep).join('/');
    if (!this.prefixActive) return rel;
    const dir = this.scope.find((d) => d === path.resolve(noteDir)) || path.resolve(noteDir);
    return rel ? path.basename(dir) + '/' + rel : path.basename(dir);
  }

  // 索引 key -> 绝对路径
  absFor(key) {
    const k = String(key).split(path.sep).join('/');
    if (this.prefixActive) {
      const i = k.indexOf('/');
      const name = i === -1 ? k : k.slice(0, i);
      const rest = i === -1 ? '' : k.slice(i + 1);
      const dir = this.scope.find((d) => path.basename(d) === name);
      if (dir) return path.join(dir, rest);
    }
    return path.join(this.notesDir, k);
  }

  isIgnoredDir(dirName) {
    return this.ignoreDirs.has(dirName);
  }

  _isCacheFile(absPath) {
    if (!this.indexPath) return false;
    if (path.dirname(absPath) !== path.dirname(this.indexPath)) return false;
    const base = path.basename(this.indexPath);
    const stem = base.toLowerCase().endsWith('.json') ? base.slice(0, -5) : base;
    const name = path.basename(absPath);
    return name === base || name.startsWith(stem + '.docs-') || name.startsWith(stem + '.postings-');
  }

  scan() {
    const files = this._walk();
    for (const absPath of files) {
      this._indexFile(absPath);
    }
    return {
      total: this.docs.size,
      errors: this.errors.length,
      ignoredDirs: this.ignoreDirs.size,
    };
  }

  _walk() {
    const out = [];
    const stack = [...this.scope];
    const visited = new Set();
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (this.isIgnoredDir(e.name)) continue;
          stack.push(full);
        } else if (e.isFile() && !this._isCacheFile(full) && ALL_SUPPORTED_RE.test(e.name)) {
          out.push(full);
        } else if (e.isSymbolicLink()) {
          let st;
          try {
            st = fs.statSync(full);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (this.isIgnoredDir(e.name)) continue;
            let real;
            try {
              real = fs.realpathSync(full);
            } catch {
              real = full;
            }
            if (visited.has(real)) continue;
            visited.add(real);
            stack.push(full);
          } else if (st.isFile() && !this._isCacheFile(full) && ALL_SUPPORTED_RE.test(e.name)) {
            out.push(full);
          }
        }
      }
    }
    return out;
  }

  _parseWith(absPath, st, content) {
    const relPath = this.keyForAbs(absPath);
    if (!relPath) return null;
    const isMd = MD_RE.test(absPath);
    const isCode = CODE_RE.test(absPath);
    // macOS 云盘/NAS 的「未下载」占位文件（blocks=0 但 size>0）：读取会长时间超时，
    // 这里只登记元信息，正文留空；下载落地后「重新扫描」即可补全全文索引
    if (content === null) {
      const title = path.basename(relPath).replace(/\.[^.]+$/, '');
      return {
        relPath,
        absPath,
        title,
        tags: [],
        size: st.size,
        mtimeMs: st.mtimeMs,
        content: '',
        body: '',
        headings: [],
        links: [],
        placeholder: true,
        titleT: tokenCountMap(title),
        tagT: new Map(),
        headT: new Map(),
        bodyT: new Map(),
      };
    }
    let tags = [];
    let body = content;
    let title = '';
    let headings = [];
    let links = [];
    if (isMd) {
      const fm = parseFrontmatter(content);
      tags = fm.tags;
      body = fm.body;
      title = extractTitle(body, relPath);
      headings = buildHeadings(body);
      links = extractInternalLinks(body, relPath);
    } else if (isCode) {
      // 代码文件：从文件名提取标题，从内容中提取注释作为摘要
      title = path.basename(relPath).replace(/\.[^.]+$/, '');
      // 尝试提取文件顶部注释作为摘要
      const commentMatch = content.match(/^(?:\/\/|#|\/\*|\*|--;?|""")\s*(.+)/m);
      if (commentMatch) body = commentMatch[1].trim() + '\n' + content;
    } else {
      title = path.basename(relPath).replace(/\.[^.]+$/, '');
    }
    body = stripInlineBase64(body);
    return {
      relPath,
      absPath,
      title,
      tags,
      size: st.size,
      mtimeMs: st.mtimeMs,
      content,
      body,
      headings,
      links,
      titleT: tokenCountMap(title),
      tagT: tokenCountMap(tags.join(' ')),
      headT: tokenCountMap(headings.map((h) => h.text).join(' ')),
      bodyT: tokenCountMap(body),
    };
  }

  _parse(absPath) {
    const relPath = this.keyForAbs(absPath);
    if (!relPath) return null;
    let st;
    try {
      st = fs.statSync(absPath);
    } catch (err) {
      this.errors.push(`${relPath}: ${err.message}`);
      return null;
    }
    const isPlaceholder = st.size > 0 && st.blocks === 0;
    if (isPlaceholder) return this._parseWith(absPath, st, null);
    let content;
    try {
      let buf = fs.readFileSync(absPath);
      buf = this.decodeFile(absPath, buf);
      content = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    } catch (err) {
      this.errors.push(`${relPath}: ${err.message}`);
      return null;
    }
    return this._parseWith(absPath, st, content);
  }

  async _parseAsync(absPath) {
    const relPath = this.keyForAbs(absPath);
    if (!relPath) return null;
    let st;
    try {
      st = await fsp.stat(absPath);
    } catch (err) {
      this.errors.push(`${relPath}: ${err.message}`);
      return null;
    }
    const isPlaceholder = st.size > 0 && st.blocks === 0;
    if (isPlaceholder) return this._parseWith(absPath, st, null);
    let content;
    try {
      let buf = await fsp.readFile(absPath);
      buf = await this.decodeFile(absPath, buf);
      content = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    } catch (err) {
      this.errors.push(`${relPath}: ${err.message}`);
      return null;
    }
    return this._parseWith(absPath, st, content);
  }

  _indexDoc(doc) {
    if (!doc) return null;
    this._removeDoc(doc.relPath);
    this.docs.set(doc.relPath, doc);
    const tokens = new Set();
    for (const [tok, cnt] of doc.titleT) { this._addPosting(tok, doc.relPath, { t: cnt }); tokens.add(tok); }
    for (const [tok, cnt] of doc.tagT) { this._addPosting(tok, doc.relPath, { g: cnt }); tokens.add(tok); }
    for (const [tok, cnt] of doc.headT) { this._addPosting(tok, doc.relPath, { h: cnt }); tokens.add(tok); }
    for (const [tok, cnt] of doc.bodyT) { this._addPosting(tok, doc.relPath, { b: cnt }); tokens.add(tok); }
    // 每个文档只保留 token 集合（删除/重建时用），不再长期保留四份带计数的 Map，降低内存占用
    doc.tokens = tokens;
    delete doc.titleT;
    delete doc.tagT;
    delete doc.headT;
    delete doc.bodyT;
    return doc;
  }

  _indexFile(absPath) {
    return this._indexDoc(this._parse(absPath));
  }

  async _indexFileAsync(absPath) {
    return this._indexDoc(await this._parseAsync(absPath));
  }

  _addPosting(tok, relPath, fields) {
    let map = this.index.get(tok);
    if (!map) {
      map = new Map();
      this.index.set(tok, map);
    }
    const entry = map.get(relPath) || { t: 0, g: 0, h: 0, b: 0 };
    entry.t += fields.t || 0;
    entry.g += fields.g || 0;
    entry.h += fields.h || 0;
    entry.b += fields.b || 0;
    map.set(relPath, entry);
  }

  _removeDoc(relPath) {
    const doc = this.docs.get(relPath);
    if (doc) {
      for (const tok of docTokenSet(doc)) {
        const map = this.index.get(tok);
        if (map) {
          map.delete(relPath);
          if (map.size === 0) this.index.delete(tok);
        }
      }
      this.docs.delete(relPath);
    }
  }

  get(relPath) {
    return this.docs.get(relPath);
  }

  // 从缓存加载的索引不含全文（save 不持久化 body），此处按需回读并缓存
  ensureBody(relPath) {
    const doc = this.docs.get(relPath);
    if (!doc) return null;
    if (doc.body != null) return doc.body;
    const abs = this.absFor(relPath);
    try {
      // 云端占位文件（未下载）直接跳过，避免读取长时间超时
      const st = fs.statSync(abs);
      if (st.size > 0 && st.blocks === 0) {
        doc.body = '';
        return doc.body;
      }
    } catch { /* 文件暂不可用，按空正文处理 */ }
    try {
      const parsed = this._parse(abs);
      if (parsed) {
        doc.body = parsed.body;
        if (!parsed.placeholder) doc.placeholder = false;
      }
    } catch (err) {
      this.errors.push(`${relPath}: ${err.message}`);
    }
    if (doc.body == null) doc.body = '';
    return doc.body;
  }

  add(absPath) {
    const relPath = this.keyForAbs(absPath);
    if (!relPath) return { relPath: null, doc: null };
    return { relPath, doc: this._indexFile(absPath) };
  }

  remove(absPath) {
    const relPath = this.keyForAbs(absPath);
    if (relPath) this._removeDoc(relPath);
  }

  rename(fromRel, toAbs) {
    this._removeDoc(String(fromRel).split(path.sep).join('/'));
    const { relPath, doc } = this.add(toAbs);
    return { relPath, doc };
  }

  stats() {
    const tagCount = new Map();
    for (const doc of this.docs.values()) {
      for (const t of doc.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    }
    return {
      total: this.docs.size,
      errors: this.errors.length,
      topTags: [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30),
    };
  }

  _manifestDoc(doc) {
    return {
      relPath: doc.relPath,
      title: doc.title,
      tags: doc.tags,
      size: doc.size,
      mtimeMs: doc.mtimeMs,
      headings: doc.headings,
      links: doc.links || [],
      tokens: [...docTokenSet(doc)],
      placeholder: !!doc.placeholder,
    };
  }

  _buildShardTokens() {
    const shards = Array.from({ length: SHARD_COUNT }, () => []);
    for (const token of this.index.keys()) shards[shardOfToken(token)].push(token);
    return shards;
  }

  _buildDocShards() {
    const shards = Array.from({ length: DOC_SHARD_COUNT }, () => ({}));
    for (const [relPath, doc] of this.docs) {
      shards[hashString(relPath) % DOC_SHARD_COUNT][relPath] = this._manifestDoc(doc);
    }
    return shards;
  }

  // v3: 文档清单分片 + 倒排索引分片，启动时逐片异步加载
  save(indexPath) {
    const savedAt = Date.now();
    const manifest = {
      version: 3,
      savedAt,
      scope: this.scope,
      shardCount: SHARD_COUNT,
      docShardCount: DOC_SHARD_COUNT,
    };
    const docShards = this._buildDocShards();
    const shards = this._buildShardTokens();
    try {
      for (let i = 0; i < DOC_SHARD_COUNT; i++) {
        fs.writeFileSync(docShardPath(indexPath, i), JSON.stringify(docShards[i]), 'utf8');
      }
      for (let i = 0; i < SHARD_COUNT; i++) {
        const obj = {};
        for (const token of shards[i]) obj[token] = [...this.index.get(token).entries()];
        fs.writeFileSync(shardPath(indexPath, i), JSON.stringify(obj), 'utf8');
      }
      // 清单最后写：清单存在就代表分片已写完
      fs.writeFileSync(indexPath, JSON.stringify(manifest), 'utf8');
      return {
        ok: true,
        docs: this.docs.size,
        tokens: this.index.size,
        shards: SHARD_COUNT,
        docShards: DOC_SHARD_COUNT,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // 索引范围变化但只新增目录时：迁移已有 key 的前缀，避免全量重读文件
  // 返回 true 表示迁移成功（缓存可继续使用），false 表示需要全量重建
  rekeyForScope(oldScope) {
    const old = (oldScope || []).map((d) => path.resolve(d));
    const oldPrefixActive = old.length > 1;
    if (oldPrefixActive === this.prefixActive) {
      if (!this.prefixActive) return old[0] === path.resolve(this.notesDir);
      // 多目录 → 多目录：仅当目录集合未变化时 key 才一致
      const oldNames = new Set(old.map((d) => path.basename(d)));
      const newNames = new Set(this.scope.map((d) => path.basename(d)));
      return oldNames.size === newNames.size && [...oldNames].every((n) => newNames.has(n));
    }
    if (oldPrefixActive && !this.prefixActive) {
      // 从多目录切回单目录：只保留属于新 notesDir 的条目
      const keep = path.resolve(this.notesDir);
      const names = new Set(old.map((d) => path.basename(d)));
      const strip = (k) => {
        const i = k.indexOf('/');
        if (i === -1) return null;
        const name = k.slice(0, i);
        if (!names.has(name)) return null;
        return name === path.basename(keep) ? k.slice(i + 1) : null;
      };
      const newDocs = new Map();
      for (const [k, v] of this.docs) {
        const nk = strip(k);
        if (nk == null) continue;
        v.relPath = nk;
        newDocs.set(nk, v);
      }
      const newIndex = new Map();
      for (const [tok, entries] of this.index) {
        const m = new Map();
        for (const [k, v] of entries) {
          const nk = strip(k);
          if (nk != null) m.set(nk, v);
        }
        if (m.size) newIndex.set(tok, m);
      }
      this.docs = newDocs;
      this.index = newIndex;
      return true;
    }
    // 从单目录切到多目录：所有旧条目都属于旧 notesDir，补上目录名前缀
    const prefix = path.basename(old[0] || this.notesDir) + '/';
    const newDocs = new Map();
    for (const [k, v] of this.docs) {
      const nk = k.startsWith(prefix) ? k : prefix + k;
      v.relPath = nk;
      newDocs.set(nk, v);
    }
    const newIndex = new Map();
    for (const [tok, entries] of this.index) {
      const m = new Map();
      for (const [k, v] of entries) m.set(k.startsWith(prefix) ? k : prefix + k, v);
      newIndex.set(tok, m);
    }
    this.docs = newDocs;
    this.index = newIndex;
    return true;
  }

  _docFromManifest(d) {
    const tokens = Array.isArray(d.tokens) ? d.tokens : [
      ...(d.titleT || []).map((x) => x[0]),
      ...(d.tagT || []).map((x) => x[0]),
      ...(d.headT || []).map((x) => x[0]),
      ...(d.bodyT || []).map((x) => x[0]),
    ];
    return {
      relPath: d.relPath,
      title: d.title,
      tags: d.tags,
      size: d.size,
      mtimeMs: d.mtimeMs,
      headings: d.headings,
      links: d.links || [],
      tokens: new Set(tokens),
      placeholder: !!d.placeholder,
    };
  }

  _loadDocsFromManifest(data, indexPath) {
    this.docs.clear();
    this.index.clear();
    if (data.version >= 3 && data.docShardCount > 0 && !data.docs) {
      for (let i = 0; i < data.docShardCount; i++) {
        const obj = JSON.parse(fs.readFileSync(docShardPath(indexPath, i), 'utf8'));
        for (const [relPath, d] of Object.entries(obj)) this.docs.set(relPath, this._docFromManifest(d));
      }
      return;
    }
    for (const [relPath, d] of Object.entries(data.docs || {})) {
      this.docs.set(relPath, this._docFromManifest(d));
    }
  }

  _loadLegacyIndex(data) {
    for (const [token, entries] of Object.entries(data.index)) {
      this.index.set(token, new Map(entries));
    }
  }

  // v3: 从磁盘加载索引（同步版，仅兼容旧调用；启动主流程用 loadAsync 分批加载）
  load(indexPath) {
    try {
      const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (!data.docs && !data.docShardCount && !data.index && !data.shardCount) return { ok: false, error: '索引格式无效' };
      if (!data.version || data.version < 2) return { ok: false, error: '索引缓存版本过旧' };
      this._loadDocsFromManifest(data, indexPath);
      if (data.version < 3 || !data.shardCount) {
        this._loadLegacyIndex(data);
      } else {
        for (let i = 0; i < data.shardCount; i++) {
          const obj = JSON.parse(fs.readFileSync(shardPath(indexPath, i), 'utf8'));
          for (const [token, entries] of Object.entries(obj)) this.index.set(token, new Map(entries));
        }
      }
      return {
        ok: true,
        docs: this.docs.size,
        tokens: this.index.size,
        savedAt: data.savedAt,
        scope: Array.isArray(data.scope) ? data.scope : null,
        shards: data.version >= 3 ? (data.shardCount || 0) : 0,
        legacy: data.version < 3,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // v1.1: 增量更新——只重新索引已变更的文件
  incrementalScan() {
    const files = this._walk();
    const currentPaths = new Set();
    let added = 0, updated = 0, removed = 0;
    // 检查已有文件是否变更或被删除
    for (const [relPath, doc] of this.docs) {
      const absPath = this.absFor(relPath);
      if (!fs.existsSync(absPath)) {
        this._removeDoc(relPath);
        removed++;
        continue;
      }
      try {
        const st = fs.statSync(absPath);
        if (Math.abs(st.mtimeMs - doc.mtimeMs) > 100) {
          this._indexFile(absPath);
          updated++;
        }
      } catch {}
    }
    // 索引新增文件
    for (const absPath of files) {
      const relPath = this.keyForAbs(absPath);
      currentPaths.add(relPath);
      if (!this.docs.has(relPath)) {
        this._indexFile(absPath);
        added++;
      }
    }
    return { total: this.docs.size, added, updated, removed, errors: this.errors.length };
  }
// v1.3: 获取笔记引用关系图
  getLinkGraph() {
    const nodes = [];
    const edges = [];
    const nodeSet = new Set();
    for (const [relPath, doc] of this.docs) {
      if (!nodeSet.has(relPath)) {
        nodeSet.add(relPath);
        nodes.push({ id: relPath, title: doc.title, tags: doc.tags });
      }
      // doc.links 在解析时已按索引 key（含多目录前缀）解析为完整路径，直接使用即可；
      // 早期实现会再补一次目录前缀，导致多目录模式下出现「云端同步/云端同步/…」的错误目标
      for (const rawTarget of (doc.links || [])) {
        let target = String(rawTarget);
        try { target = decodeURIComponent(target); } catch { /* 保留原样 */ }
        if (!nodeSet.has(target)) {
          nodeSet.add(target);
          const targetDoc = this.docs.get(target);
          nodes.push({ id: target, title: targetDoc?.title || target, tags: targetDoc?.tags || [], missing: !targetDoc });
        }
        edges.push({ source: relPath, target });
      }
    }
    return { nodes, edges };
  }

  // ---------- 异步版本（启动后台建索引用：分批让出事件循环，UI 不卡） ----------
  async _walkAsync() {
    const out = [];
    const stack = [...this.scope];
    const visited = new Set();
    let n = 0;
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (this.isIgnoredDir(e.name)) continue;
          stack.push(full);
        } else if (e.isFile() && !this._isCacheFile(full) && ALL_SUPPORTED_RE.test(e.name)) {
          out.push(full);
        } else if (e.isSymbolicLink()) {
          let st;
          try {
            st = await fsp.stat(full);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (this.isIgnoredDir(e.name)) continue;
            let real;
            try {
              real = await fsp.realpath(full);
            } catch {
              real = full;
            }
            if (visited.has(real)) continue;
            visited.add(real);
            stack.push(full);
          } else if (st.isFile() && !this._isCacheFile(full) && ALL_SUPPORTED_RE.test(e.name)) {
            out.push(full);
          }
        }
        if (++n % 400 === 0) await new Promise((r) => setImmediate(r));
      }
    }
    return out;
  }

  async scanAsync() {
    const files = await this._walkAsync();
    this.progress = { phase: 'index', done: 0, total: files.length };
    for (let i = 0; i < files.length; i++) {
      await this._indexFileAsync(files[i]);
      this.progress.done = i + 1;
      if (i % 8 === 7) await yieldNow();
    }
    this.progress = null;
    return {
      total: this.docs.size,
      errors: this.errors.length,
      ignoredDirs: this.ignoreDirs.size,
    };
  }

  async incrementalScanAsync() {
    const files = await this._walkAsync();
    const currentPaths = new Set();
    let added = 0, updated = 0, removed = 0;
    this.progress = { phase: 'diff', done: 0, total: this.docs.size + files.length };
    let checked = 0;
    for (const [relPath, doc] of this.docs) {
      const absPath = this.absFor(relPath);
      let st = null;
      try {
        st = await fsp.stat(absPath);
      } catch {
        st = null;
      }
      if (!st) {
        this._removeDoc(relPath);
        removed++;
      } else if (Math.abs(st.mtimeMs - doc.mtimeMs) > 100) {
        await this._indexFileAsync(absPath);
        updated++;
      }
      if (++checked % 50 === 0) {
        this.progress.done = checked;
        await yieldNow();
      }
    }
    for (let i = 0; i < files.length; i++) {
      const absPath = files[i];
      const relPath = this.keyForAbs(absPath);
      currentPaths.add(relPath);
      if (!this.docs.has(relPath)) {
        await this._indexFileAsync(absPath);
        added++;
      }
      this.progress.done = checked + i + 1;
      if (i % 8 === 7) await yieldNow();
    }
    this.progress = null;
    return { total: this.docs.size, added, updated, removed, errors: this.errors.length };
  }

  async loadAsync(indexPath) {
    try {
      const raw = await fsp.readFile(indexPath, 'utf8');
      const data = JSON.parse(raw);
      if (!data.docs && !data.docShardCount && !data.index && !data.shardCount) return { ok: false, error: '索引格式无效' };
      if (!data.version || data.version < 2) return { ok: false, error: '索引缓存版本过旧' };
      this.docs.clear();
      this.index.clear();
      const hasDocShards = data.version >= 3 && data.docShardCount > 0 && !data.docs;
      if (hasDocShards) {
        this.progress = { phase: 'docs', done: 0, total: data.docShardCount };
        for (let i = 0; i < data.docShardCount; i++) {
          const text = await fsp.readFile(docShardPath(indexPath, i), 'utf8');
          const obj = JSON.parse(text);
          for (const [relPath, d] of Object.entries(obj)) this.docs.set(relPath, this._docFromManifest(d));
          this.progress.done = i + 1;
          await yieldNow();
        }
      } else {
        const docEntries = Object.entries(data.docs || {});
        this.progress = { phase: 'docs', done: 0, total: docEntries.length };
        let docN = 0;
        for (const [relPath, d] of docEntries) {
          this.docs.set(relPath, this._docFromManifest(d));
          if (++docN % 200 === 0) {
            this.progress.done = docN;
            await yieldNow();
          }
        }
        this.progress.done = docEntries.length;
      }

      const isV3 = data.version >= 3 && data.shardCount > 0;
      if (isV3) {
        // v3：倒排索引分成多个小文件，逐片读取/解析，片与片之间让出事件循环
        const total = data.shardCount;
        this.progress = { phase: 'load', done: 0, total };
        for (let i = 0; i < total; i++) {
          const text = await fsp.readFile(shardPath(indexPath, i), 'utf8');
          const obj = JSON.parse(text);
          for (const [token, entries] of Object.entries(obj)) {
            this.index.set(token, new Map(entries));
          }
          this.progress.done = i + 1;
          await yieldNow();
        }
      } else {
        // v2：兼容旧的单文件缓存，首次加载后由启动流程改存为 v3
        const entries = Object.entries(data.index);
        this.progress = { phase: 'load', done: 0, total: entries.length };
        let n = 0;
        for (const [token, list] of entries) {
          this.index.set(token, new Map(list));
          if (++n % 1000 === 0) {
            this.progress.done = n;
            await yieldNow();
          }
        }
      }
      this.progress = null;
      return {
        ok: true,
        docs: this.docs.size,
        tokens: this.index.size,
        savedAt: data.savedAt,
        scope: Array.isArray(data.scope) ? data.scope : null,
        shards: isV3 ? data.shardCount : 0,
        legacy: !isV3,
      };
    } catch (err) {
      this.progress = null;
      return { ok: false, error: err.message };
    }
  }

  // v3 保存：分片写盘，避免一次性 JSON.stringify 上百 MB 长时间阻塞
  async saveAsync(indexPath) {
    const savedAt = Date.now();
    const manifest = {
      version: 3,
      savedAt,
      scope: this.scope,
      shardCount: SHARD_COUNT,
      docShardCount: DOC_SHARD_COUNT,
    };
    const docShards = this._buildDocShards();
    const shards = this._buildShardTokens();
    try {
      for (let i = 0; i < DOC_SHARD_COUNT; i++) {
        await fsp.writeFile(docShardPath(indexPath, i), JSON.stringify(docShards[i]), 'utf8');
        await yieldNow();
      }
      for (let i = 0; i < SHARD_COUNT; i++) {
        const obj = {};
        for (const token of shards[i]) obj[token] = [...this.index.get(token).entries()];
        await fsp.writeFile(shardPath(indexPath, i), JSON.stringify(obj), 'utf8');
        if (i % 2 === 1) await yieldNow();
      }
      // 清单最后写：清单存在就代表分片已写完
      await fsp.writeFile(indexPath, JSON.stringify(manifest), 'utf8');
      return {
        ok: true,
        docs: this.docs.size,
        tokens: this.index.size,
        shards: SHARD_COUNT,
        docShards: DOC_SHARD_COUNT,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = { Indexer, parseFrontmatter, extractTitle, SHARD_COUNT };
