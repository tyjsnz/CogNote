/* 知识库智能体 前端逻辑 */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const state = {
    config: null,
    tree: null,
    currentRel: null,     // 当前打开的笔记
    currentDir: '',       // 新建笔记时的默认目录
    selectedRels: [],     // 当前笔记 + 所属分类的所有笔记
    editing: false,
    searchMode: false,
    activeTag: '',
    prevRel: null,        // 新建/编辑取消时返回的原笔记
    prevNoteDir: '',      // prevRel 所属的笔记目录
    reviewMode: false,    // 复习模式：打开笔记后显示评分面板
    cloudSeenChangeAt: 0, // 云端同步最近一次落地变更时间（轮询刷新树用）
    cloudStatus: null,
  };

  // ---------- 界面状态持久化（折叠/当前笔记/目录开关）----------
  function loadUI() {
    const base = { expanded: new Set(), view: null, coverOn: true, aiCollapsed: true, sidebarCollapsed: false };
    try {
      const raw = localStorage.getItem('kb.ui');
      if (raw) {
        const o = JSON.parse(raw);
        return {
          expanded: new Set(Array.isArray(o.expanded) ? o.expanded : []),
          view: o.view || null,
          coverOn: o.coverOn !== false,
          aiCollapsed: o.aiCollapsed !== false,
          sidebarCollapsed: !!o.sidebarCollapsed,
        };
      }
    } catch (e) { /* ignore */ }
    return base;
  }

  let ui = loadUI();

  function saveUI() {
    try {
      localStorage.setItem('kb.ui', JSON.stringify({
        expanded: [...ui.expanded],
        view: ui.view,
        coverOn: ui.coverOn,
        aiCollapsed: ui.aiCollapsed,
        sidebarCollapsed: !!ui.sidebarCollapsed,
      }));
    } catch (e) { /* ignore */ }
  }

  // ---------- 主题系统（跟随系统 + 手动切换，localStorage 持久化）----------
  const THEME_KEY = 'kb.theme';
  const VALID_THEMES = ['system', 'light', 'dark', 'warm', 'typora'];
  let themePref = 'system';
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (VALID_THEMES.includes(v)) themePref = v;
  } catch (e) { /* ignore */ }
  const mqDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    if (themePref !== 'system') return themePref;
    return mqDark && mqDark.matches ? 'dark' : 'light';
  }

  function monacoThemeName() {
    return resolveTheme() === 'dark' ? 'vs-dark' : 'vs';
  }

  function applyTheme() {
    const t = resolveTheme();
    const root = document.documentElement;
    root.setAttribute('data-theme', t);
    root.style.colorScheme = t === 'dark' ? 'dark' : 'light';
    const hl = document.getElementById('hljs-theme');
    if (hl) {
      hl.href = t === 'dark'
        ? 'vendor/highlightjs/highlight.js/styles/github-dark.min.css'
        : 'vendor/highlightjs/highlight.js/styles/github.min.css';
    }
    if (typeof monaco !== 'undefined' && monacoEditor) {
      try { monaco.editor.setTheme(monacoThemeName()); } catch (e) { /* ignore */ }
    }
    if (typeof vditor !== 'undefined' && vditor && vditor.setThemeName) {
      vditor.setThemeName(cherryThemeName());
    }
    document.querySelectorAll('[data-theme-opt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.themeOpt === themePref);
    });
  }

  function setTheme(pref) {
    themePref = VALID_THEMES.includes(pref) ? pref : 'system';
    try { localStorage.setItem(THEME_KEY, themePref); } catch (e) { /* ignore */ }
    applyTheme();
  }

  if (mqDark) {
    const onSchemeChange = () => { if (themePref === 'system') applyTheme(); };
    if (mqDark.addEventListener) mqDark.addEventListener('change', onSchemeChange);
    else if (mqDark.addListener) mqDark.addListener(onSchemeChange);
  }

  // ---------- helpers ----------
  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast ' + (isErr ? 'err' : '');
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.className = 'toast hidden'), 3000);
  }
  window.toast = toast;

  // 常驻进行中提示（不自动消失），返回 finish(完成消息, 是否出错) 收尾
  function busyToast(msg) {
    const el = $('#toast');
    clearTimeout(el._t);
    el.className = 'toast busy';
    el.innerHTML = '<span class="toast-spin"></span><span class="toast-msg"></span>';
    el.querySelector('.toast-msg').textContent = msg;
    let done = false;
    return {
      finish(finalMsg, isErr) {
        if (done) return;
        done = true;
        clearTimeout(el._t);
        if (!finalMsg) {
          el.className = 'toast hidden';
          return;
        }
        el.textContent = finalMsg;
        el.className = 'toast ' + (isErr ? 'err' : '');
        el._t = setTimeout(() => (el.className = 'toast hidden'), isErr ? 5000 : 3000);
      },
    };
  }

  // ---------- 通用输入框 / 确认框（Electron 不支持 window.prompt/confirm，自绘替代） ----------
  // askInput：返回 Promise<string|null>（null = 取消），用法同 prompt(msg, default)
  function askInput(msg, def) {
    return new Promise((resolve) => {
      const dlg = $('#dialog-prompt');
      const input = $('#prompt-input');
      $('#prompt-title').textContent = msg;
      input.value = def == null ? '' : String(def);
      let settled = false;
      const close = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey, true);
        dlg.classList.add('hidden');
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); close(input.value); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); }
      };
      $('#btn-prompt-ok').onclick = () => close(input.value);
      $('#btn-prompt-cancel').onclick = () => close(null);
      // 点遮罩层取消
      dlg.onclick = (e) => { if (e.target === dlg) close(null); };
      document.addEventListener('keydown', onKey, true);
      dlg.classList.remove('hidden');
      setTimeout(() => { input.focus(); input.select(); }, 30);
    });
  }

  // askConfirm：返回 Promise<boolean>，用法同 confirm(msg)
  function askConfirm(msg, title) {
    return new Promise((resolve) => {
      const dlg = $('#dialog-confirm');
      $('#confirm-title').textContent = title || '确认操作';
      $('#confirm-msg').textContent = msg;
      let settled = false;
      const close = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey, true);
        dlg.classList.add('hidden');
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); close(true); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
      };
      $('#btn-confirm-ok').onclick = () => close(true);
      $('#btn-confirm-cancel').onclick = () => close(false);
      dlg.onclick = (e) => { if (e.target === dlg) close(false); };
      document.addEventListener('keydown', onKey, true);
      dlg.classList.remove('hidden');
      setTimeout(() => $('#btn-confirm-ok').focus(), 30);
    });
  }

  async function api(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    // 公网实例开启了访问口令：会话过期时回到登录页
    if (res.status === 401 && data && data.authRequired) {
      location.replace('/login.html');
      throw new Error('未登录');
    }
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // 用于 HTML 属性选择器 [data-rel="..."] 中的字符串转义（不改变字面量）
  function escAttr(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function highlight(text, terms) {
    let out = esc(text);
    for (const t of terms) {
      if (!t) continue;
      const re = new RegExp('(' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      out = out.replace(re, '<mark>$1</mark>');
    }
    return out;
  }

  function relDir(rel) {
    const idx = rel.lastIndexOf('/');
    return idx === -1 ? '' : rel.slice(0, idx);
  }

  function dirName(rel) {
    const d = relDir(rel);
    if (!d) return '(根目录)';
    const parts = d.split('/');
    return parts[parts.length - 1];
  }

  function relExists(rel) {
    let found = false;
    (function walk(n) {
      if (!n || found) return;
      if (n.type === 'file' && n.relPath === rel) found = true;
      else if (n.type === 'dir') n.children.forEach(walk);
    })(state.tree);
    return found;
  }

  // 统计节点（含递归子节点）下的笔记文件数量
  function countFiles(node) {
    if (!node) return 0;
    if (node.type === 'file') return 1 + (node.children || []).reduce((a, c) => a + countFiles(c), 0);
    return (node.children || []).reduce((a, c) => a + countFiles(c), 0);
  }

  function uniqueRel(dir, baseName) {
    const mk = (n) => (dir ? dir + '/' : '') + n + '.md';
    if (!relExists(mk(baseName))) return mk(baseName);
    for (let i = 2; i < 99; i++) {
      if (!relExists(mk(baseName + ' (' + i + ')'))) return mk(baseName + ' (' + i + ')');
    }
    return mk(baseName + '-' + Date.now());
  }

  async function fetchConfig() {
    state.config = await api('/api/config');
    const logoutBtn = $('#btn-logout');
    if (logoutBtn) logoutBtn.classList.toggle('hidden', !state.config.auth?.enabled);
    const lockBtn = $('#btn-lock');
    if (lockBtn) lockBtn.classList.toggle('hidden', !state.config.auth?.enabled);
    const badge = $('#ai-badge');
    const provider = (state.config.ai?.provider || 'deepseek').toUpperCase();
    if (state.config.aiConfigured) {
      badge.textContent = 'AI: ' + provider;
      badge.className = 'badge ok';
    } else {
      badge.textContent = 'AI 未配置';
      badge.className = 'badge';
    }
    updateCloudBadge(state.config.cloud);
  }

  // ---------- 云端同步状态 ----------
  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function updateCloudBadge(cloud) {
    const el = $('#cloud-badge');
    if (!el) return;
    const c = cloud || {};
    if (!c.enabled) {
      el.textContent = '☁️ 未启用';
      el.className = 'badge cloud-badge';
      el.title = '云端同步未启用，点击打开设置';
      return;
    }
    if (!c.tokenSet || !c.url) {
      el.textContent = '☁️ 待配置';
      el.className = 'badge cloud-badge warn';
      el.title = '请先在设置中填写云端地址和 Token';
      return;
    }
    const st = state.cloudStatus || {};
    if (st.syncing) {
      el.textContent = '☁️ 同步中...';
      el.className = 'badge cloud-badge syncing';
      el.title = '正在与云端同步';
      return;
    }
    if (st.lastError) {
      el.textContent = '☁️ 同步失败';
      el.className = 'badge cloud-badge err';
      el.title = '上次同步失败：' + st.lastError;
      return;
    }
    if (st.lastSyncAt) {
      el.textContent = '☁️ 已同步 ' + fmtTime(st.lastSyncAt);
      el.className = 'badge cloud-badge ok';
      el.title = '最近同步：' + new Date(st.lastSyncAt).toLocaleString() + '，点击立即同步';
    } else {
      el.textContent = '☁️ 待同步';
      el.className = 'badge cloud-badge';
      el.title = '点击立即同步';
    }
  }

  function renderCloudSettingsStatus(st) {
    const el = $('#cfg-cloud-status');
    if (!el) return;
    const s = st || {};
    if (!s.enabled) { el.textContent = '未启用'; return; }
    if (!s.configured) { el.textContent = '待配置（请填写地址与 Token）'; return; }
    if (s.syncing) { el.textContent = '同步中...'; return; }
    if (s.lastError) { el.textContent = '最近同步失败：' + s.lastError; return; }
    if (s.lastSyncAt) {
      const sum = s.lastSummary || {};
      el.textContent = '最近同步 ' + new Date(s.lastSyncAt).toLocaleString()
        + `（上传 ${sum.pushed || 0} / 下载 ${sum.pulled || 0} / 删除 ${(sum.deleted || 0) + (sum.remoteDeleted || 0)} / 冲突 ${sum.conflicts || 0}）`;
    } else {
      el.textContent = '尚未同步';
    }
  }

  // 拉取同步状态；云端的变更落地后自动刷新目录树
  async function refreshCloudStatus(silent = true) {
    if (!state.config?.cloud?.enabled) {
      updateCloudBadge(state.config?.cloud);
      return null;
    }
    try {
      const st = await api('/api/cloud/status');
      state.cloudStatus = st;
      updateCloudBadge(state.config.cloud);
      renderCloudSettingsStatus(st);
      if (st.lastChangeAt && st.lastChangeAt > state.cloudSeenChangeAt) {
        state.cloudSeenChangeAt = st.lastChangeAt;
        await Promise.all([loadTree(), loadTags(), loadStats()]);
        if (!state.editing && state.currentRel && !relExists(applyDirPrefix(state.currentRel, state.currentNoteDir))) {
          selectDir(state.currentDir || '');
        }
      }
      return st;
    } catch (e) {
      if (!silent) toast('获取同步状态失败: ' + e.message, true);
      return null;
    }
  }

  async function cloudSyncNow(manual = true) {
    if (!state.config?.cloud?.enabled) {
      if (manual) toast('请先在设置中启用云端同步', true);
      return null;
    }
    const el = $('#cloud-badge');
    if (el) { el.textContent = '☁️ 同步中...'; el.className = 'badge cloud-badge syncing'; }
    try {
      const r = await api('/api/cloud/sync', { method: 'POST' });
      state.cloudStatus = r.status || null;
      if (r.summary?.error) throw new Error(r.summary.error);
      updateCloudBadge(state.config.cloud);
      renderCloudSettingsStatus(r.status);
      if (r.changed) {
        state.cloudSeenChangeAt = (r.status && r.status.lastChangeAt) || Date.now();
        await Promise.all([loadTree(), loadTags(), loadStats()]);
      }
      if (manual) {
        const s = r.summary || {};
        toast(`同步完成：上传 ${s.pushed || 0}，下载 ${s.pulled || 0}，删除 ${(s.deleted || 0) + (s.remoteDeleted || 0)}，冲突 ${s.conflicts || 0}`);
      }
      return r;
    } catch (e) {
      updateCloudBadge(state.config.cloud);
      renderCloudSettingsStatus(state.cloudStatus);
      if (manual) toast('同步失败: ' + e.message, true);
      return null;
    }
  }

  async function testCloudConnection() {
    const url = $('#cfg-cloud-url').value.trim();
    const token = $('#cfg-cloud-token').value.trim();
    if (!url) return toast('请先填写云端服务器地址', true);
    if (!token && !state.config?.cloud?.tokenSet) return toast('请先填写云端访问 Token', true);
    const el = $('#cfg-cloud-status');
    if (el) el.textContent = '正在测试连接...';
    try {
      const r = await api('/api/cloud/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true, url, token }),
      });
      if (el) el.textContent = `连接成功（服务端版本 ${r.ping?.version ?? '-'}，文件 ${r.ping?.fileCount ?? 0} 个）`;
      toast('云端连接成功');
    } catch (e) {
      if (el) el.textContent = '连接失败：' + e.message;
      toast('连接失败: ' + e.message, true);
    }
  }

  async function loadStats() {
    const d = await api('/api/stats');
    $('#note-count').textContent = d.stats.total + ' 篇';
  }

  // ---------- tree ----------
  function seedExpanded(node, depth = 0) {
    if (!node || node.type !== 'dir') return;
    if (depth < 2) ui.expanded.add(node.relPath);
    (node.children || []).forEach((c) => seedExpanded(c, depth + 1));
  }

  function pruneExpanded(node) {
    // 仅保留树中仍然存在的可展开节点（目录或带子笔记的笔记）
    const valid = new Set();
    (function walk(n) {
      if (!n) return;
      if ((n.children || []).length) valid.add(n.relPath);
      (n.children || []).forEach(walk);
    })(node);
    for (const rel of [...ui.expanded]) {
      if (rel && !valid.has(rel)) ui.expanded.delete(rel);
    }
  }

  async function loadTree() {
    const d = await api('/api/tree');
    state.tree = d.tree;
    if (!ui.expanded.size) seedExpanded(d.tree);
    pruneExpanded(d.tree);
    $('#tree').innerHTML = renderTree(state.tree);
  }

  function renderTree(node, depth = 0) {
    if (!node) return '';
    let html = '';
    const children = node.children || [];
    const isDir = node.type === 'dir';
    const rel = node.relPath;
    const branch = children.length > 0;
    const open = branch && (isDir ? (ui.expanded.size ? ui.expanded.has(rel) : depth < 2) : ui.expanded.has(rel));
    const icon = node._cloud ? '☁️' : (isDir ? '📁' : (DRAWIO_FILE_RE.test(node.name) ? '📐' : '📄'));
    html +=
      '<div class="tree-node ' + (isDir ? 'dir' : 'file') + (node._cloud ? ' cloud-root' : '') + '" data-rel="' + esc(rel) + '" data-type="' + (isDir ? 'dir' : 'file') + '" draggable="true">' +
      '<span class="arrow">' + (branch ? (open ? '▾' : '▸') : '') + '</span>' +
      '<span class="icon">' + icon + '</span>' +
      '<span>' + esc(isDir ? node.name : node.name.replace(/\.md$/i, '')) + '</span>' +
      (isDir && node.noteCount ? '<span class="count">' + node.noteCount + '</span>' : '') +
      '</div>';
    if (branch) {
      html +=
        '<div class="tree-children' + (open ? '' : ' collapsed') + '" data-parent="' + esc(rel) + '">' +
        children.map((c) => renderTree(c, depth + 1)).join('') +
        '</div>';
    }
    return html;
  }

  function bindTreeEvents() {
    $('#tree').addEventListener('click', async (e) => {
      const node = e.target.closest('.tree-node');
      if (!node) return;
      const rel = node.dataset.rel;
      const type = node.dataset.type;
      const childrenBox = document.querySelector('.tree-children[data-parent="' + escAttr(rel) + '"]');
      if (type === 'dir' && !childrenBox) {
        state.currentDir = rel;
        $('#tree').querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
        node.classList.add('active');
        clearSearch();
        selectDir(rel);
        return;
      }
      if (childrenBox) {
        if (type === 'file' && !e.target.closest('.arrow')) {
          openNote(rel);
          return;
        }
        const isCollapsed = childrenBox.classList.toggle('collapsed');
        const arrow = node.querySelector('.arrow');
        arrow.textContent = isCollapsed ? '▸' : '▾';
        if (isCollapsed) ui.expanded.delete(rel);
        else ui.expanded.add(rel);
        saveUI();
        if (type === 'dir' && !isCollapsed) {
          state.currentDir = rel;
          $('#tree').querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
          node.classList.add('active');
          clearSearch();
          selectDir(rel);
        }
        return;
      }
      if (type === 'dir') {
        state.currentDir = rel;
        $('#tree').querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
        node.classList.add('active');
        clearSearch();
        selectDir(rel);
      } else {
        openNote(rel);
      }
    });
  }

  // ---------- 目录树拖拽移动 ----------
  let _treeDrag = null; // { rel, type }
  let _dropEl = null;

  // 计算移动方案：返回 { from, to } 或 { error }
  function planTreeMove(fromRel, fromType, targetRel, targetType) {
    if (!fromRel && fromRel !== '') return { error: '无效的拖动源' };
    if (fromType === 'dir' && fromRel === '') return { error: '根目录不可移动' };
    const s = stripDirPrefix(fromRel);
    const t = stripDirPrefix(targetRel);
    if ((s.dir || '') !== (t.dir || '')) return { error: '暂不支持跨笔记目录移动' };
    const name = s.rel.split('/').pop();
    if (!name) return { error: '无效的拖动源' };
    let targetDir;
    if (targetType === 'dir') {
      targetDir = t.rel;
    } else if (/\.md$/i.test(t.rel)) {
      targetDir = t.rel.replace(/\.[mM][dD]$/, ''); // 拖到笔记上 → 放入其子笔记目录
    } else {
      targetDir = relDir(t.rel); // 拖到其他文件上 → 放入其所在目录
    }
    const fromBase = fromType === 'file' ? s.rel.replace(/\.[mM][dD]$/, '') : s.rel;
    if (targetDir === fromBase || targetDir.startsWith(fromBase + '/')) {
      return { error: fromType === 'dir' ? '不能移动到自身或其子目录下' : '不能移动到该笔记自己的子笔记目录下' };
    }
    const to = targetDir ? targetDir + '/' + name : name;
    if (to === s.rel) return { error: '位置未变化' };
    // dir：来源所属笔记目录（多目录/云同步前缀剥离后的完整路径），移动时随方案一起传递
    return { from: s.rel, to, dir: s.dir || '' };
  }

  function clearDropHighlight() {
    if (_dropEl) _dropEl.classList.remove('drop-into');
    _dropEl = null;
  }

  function markDropTarget(el) {
    if (_dropEl === el) return;
    clearDropHighlight();
    _dropEl = el;
    if (el) el.classList.add('drop-into');
  }

  function relocatePath(p, from, to) {
    if (!p) return null;
    if (p === from) return to;
    if (p.startsWith(from + '/')) return to + p.slice(from.length);
    return null;
  }

  function applyDirPrefix(rel, dir) {
    if (!dir) return rel;
    const dirName = dir.replace(/^.*[/\\]/, '');
    return rel ? dirName + '/' + rel : dirName;
  }

  // state.currentRel 是剥离前缀后的相对路径，openNote 需要带前缀的树 rel
  function openCurrentNote() {
    if (state.currentRel) return openNote(applyDirPrefix(state.currentRel, state.currentNoteDir));
    return Promise.resolve();
  }

  // 树中是否存在同名笔记（不带扩展名比较，忽略 .md 大小写）
  function treeHasFileBase(base) {
    let found = false;
    (function walk(n) {
      if (!n || found) return;
      for (const c of n.children || []) {
        if (c.type === 'file' && String(c.relPath).replace(/\.[mM][dD]$/, '') === base) { found = true; return; }
        walk(c);
      }
    })(state.tree);
    return found;
  }

  // 分类重命名（右键菜单）
  async function renameFolder() {
    const n = window._ctxNode;
    if (!n || n.type !== 'dir') return;
    if (!n.rel) { toast('根目录不可重命名', true); return; }
    const oldRel = n.rel;
    const { rel: oldBase, dir: noteDir } = stripDirPrefix(oldRel);
    if (!oldBase) { toast('笔记根目录不可重命名（请在设置中修改）', true); return; }
    const oldName = oldBase.split('/').pop();
    const name = await askInput('重命名分类：', oldName);
    if (name === null) return;
    const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    if (!clean) return;
    if (clean === oldName) { toast('名称未变化'); return; }
    const parent = oldBase.includes('/') ? oldBase.slice(0, oldBase.lastIndexOf('/')) : '';
    const toBase = parent ? parent + '/' + clean : clean;
    const to = applyDirPrefix(toBase, noteDir);
    if (treeHasFileBase(to)) {
      toast('已存在同名笔记「' + clean + '.md」，该分类会变成它的子笔记目录；如需嵌套请拖拽到该笔记上', true);
      return;
    }
    const bt = busyToast('正在重命名：' + oldRel + ' → ' + to + ' …');
    try {
      await api('/api/note/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: oldBase, to: toBase, dir: noteDir }),
      });
      bt.finish('已重命名 → ' + to);
      let reopen = null;
      let dirAffected = false;
      if (state.currentRel) {
        const nr = relocatePath(state.currentRel, oldBase, toBase);
        if (nr) { state.currentRel = nr; reopen = nr; }
      }
      if (state.currentDir) {
        const nd = relocatePath(state.currentDir, oldRel, to);
        if (nd) { state.currentDir = nd; dirAffected = true; }
      }
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      expandNodePath(to);
      if (reopen && !state.editing) {
        await openNote(applyDirPrefix(reopen, state.currentNoteDir));
      } else if (dirAffected && !reopen) {
        await selectDir(state.currentDir);
      }
    } catch (e) {
      bt.finish('重命名失败: ' + e.message, true);
      try { await loadTree(); } catch { /* ignore */ }
    }
  }

  let _treeMoving = false; // 移动进行中：禁用新的拖拽

  async function doTreeMove(plan) {
    if (_treeMoving) return;
    _treeMoving = true;
    const bt = busyToast('正在移动：' + plan.from + ' → ' + plan.to + ' …');
    // plan.from 已剥离目录前缀，不能再 stripDirPrefix（会丢 dir 落回第一个笔记目录）；用方案里携带的 dir
    const noteDir = plan.dir || '';
    const fromTree = applyDirPrefix(plan.from, noteDir);
    const toTree = applyDirPrefix(plan.to, noteDir);
    try {
      await api('/api/note/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: plan.from, to: plan.to, dir: noteDir }),
      });
      let reopen = null;
      let dirAffected = false;
      if (state.currentRel) {
        const nr = relocatePath(state.currentRel, plan.from, plan.to);
        if (nr) { state.currentRel = nr; reopen = nr; }
      }
      if (state.currentDir) {
        const nd = relocatePath(state.currentDir, fromTree, toTree);
        if (nd) { state.currentDir = nd; dirAffected = true; }
      }
      bt.finish('已移动 → ' + toTree);
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      expandNodePath(toTree);
      if (reopen && !state.editing) {
        await openNote(applyDirPrefix(reopen, state.currentNoteDir));
      } else if (reopen) {
        // 编辑中：保留编辑状态，只同步树高亮
        $('#tree').querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
        $('#tree').querySelector('.tree-node.file[data-rel="' + escAttr(applyDirPrefix(reopen, state.currentNoteDir)) + '"]')?.classList.add('active');
      } else if (dirAffected) {
        await selectDir(state.currentDir);
      }
    } catch (e) {
      bt.finish('移动失败: ' + e.message, true);
      try { await loadTree(); } catch { /* ignore */ }
    } finally {
      _treeMoving = false;
    }
  }

  function bindTreeDragDrop() {
    const treeEl = $('#tree');

    // 根据事件目标判定放置目标：节点行 → 该节点；子项空白区 → 所属目录；树空白区 → 根目录
    function dropTargetFromEvent(e) {
      const node = e.target.closest('.tree-node');
      if (node) return { rel: node.dataset.rel, type: node.dataset.type, el: node };
      const box = e.target.closest('.tree-children');
      if (box) {
        const parentRel = box.dataset.parent;
        return { rel: parentRel, type: 'dir', el: treeEl.querySelector('.tree-node[data-rel="' + escAttr(parentRel) + '"]') };
      }
      if (e.target === treeEl) {
        return { rel: '', type: 'dir', el: treeEl.querySelector('.tree-node[data-rel=""]') };
      }
      return null;
    }

    treeEl.addEventListener('dragstart', (e) => {
      const node = e.target.closest('.tree-node');
      if (!node) return;
      const rel = node.dataset.rel;
      const type = node.dataset.type;
      if (type === 'dir' && !rel) { e.preventDefault(); return; } // 根目录不可拖
      if (_treeMoving) { e.preventDefault(); return; } // 移动进行中禁止新拖拽
      _treeDrag = { rel, type };
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', rel); // Firefox 需要数据才会启动拖拽
      } catch { /* ignore */ }
      node.classList.add('dragging');
    });

    treeEl.addEventListener('dragover', (e) => {
      if (!_treeDrag) return;
      const target = dropTargetFromEvent(e);
      if (!target) { clearDropHighlight(); return; }
      const plan = planTreeMove(_treeDrag.rel, _treeDrag.type, target.rel, target.type);
      if (plan.error) {
        clearDropHighlight();
        return; // 不 preventDefault → 显示禁止放置光标
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      markDropTarget(target.el);
    });

    treeEl.addEventListener('drop', (e) => {
      e.preventDefault();
      clearDropHighlight();
      if (!_treeDrag || _treeMoving) { _treeDrag = null; return; }
      const target = dropTargetFromEvent(e);
      const drag = _treeDrag;
      _treeDrag = null;
      if (!target) return;
      const plan = planTreeMove(drag.rel, drag.type, target.rel, target.type);
      if (plan.error) { toast(plan.error, true); return; }
      doTreeMove(plan);
    });

    const cleanup = () => {
      treeEl.querySelectorAll('.tree-node.dragging').forEach((n) => n.classList.remove('dragging'));
      clearDropHighlight();
      _treeDrag = null;
    };
    treeEl.addEventListener('dragend', cleanup);
    treeEl.addEventListener('dragleave', (e) => {
      if (!treeEl.contains(e.relatedTarget)) clearDropHighlight();
    });
  }

  // ---------- 右键菜单 ----------
  function hideCtxMenu() {
    $('#ctx-menu').classList.add('hidden');
  }

  function showCtxMenu(x, y, items) {
    const menu = $('#ctx-menu');
    menu.innerHTML = items
      .map((it) =>
        it.sep
          ? '<div class="ctx-sep"></div>'
          : '<div class="ctx-item' + (it.danger ? ' danger' : '') + '" data-action="' + escAttr(it.action) + '">' + it.label + '</div>'
      )
      .join('');
    menu.classList.remove('hidden');
    const mw = menu.offsetWidth || 190;
    const mh = menu.offsetHeight || 120;
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - mw - 8)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - mh - 8)) + 'px';
    menu.querySelectorAll('.ctx-item').forEach((el) =>
      el.addEventListener('click', () => {
        hideCtxMenu();
        const fn = ctxActions[el.dataset.action];
        if (fn) fn();
      })
    );
  }

  const ctxActions = {
    // 判断目录树节点是否位于「云端同步」根分类下，返回其相对云端目录的路径
    cloudRelOf(treeRel) {
      const cloudRoot = document.querySelector('#tree .tree-node.cloud-root');
      if (!cloudRoot) return null;
      const rootRel = cloudRoot.dataset.rel;
      if (!rootRel) return treeRel || ''; // 单目录模式：整棵树就是云端目录
      if (treeRel === rootRel) return '';
      if (treeRel && treeRel.startsWith(rootRel + '/')) return treeRel.slice(rootRel.length + 1);
      return null;
    },
    share() {
      const n = window._ctxNode;
      if (!n || n.type === 'root') return;
      const dir = ctxActions.cloudRelOf(n.rel);
      if (dir === null) { toast('只能分享「云端同步」分类下的笔记或目录', true); return; }
      openShareDialog(n.rel, dir);
    },
    reveal() {
      const n = window._ctxNode;
      if (!n || n.type === 'root') return;
      const { rel, dir } = stripDirPrefix(n.rel);
      api('/api/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel, dir }),
      }).then(() => toast('已在资源管理器中打开: ' + n.rel)).catch((e) => toast(e.message, true));
    },
    // 目录 → 复习目录（已在列表中则移除），免去手工在设置里输入路径
    async 'toggle-review-dir'() {
      const n = window._ctxNode;
      const abs = ctxAbsDir(n);
      if (!abs) return toast('无法识别该目录的磁盘路径', true);
      const key = abs.replace(/[\\/]+$/, '');
      const list = (state.config.reviewDirs || []).map((s) => String(s).trim().replace(/[\\/]+$/, ''));
      const has = list.includes(key);
      const next = has ? list.filter((s) => s !== key) : [...list, abs];
      const bt = busyToast(has ? '正在移出复习目录…' : '正在加入复习目录…');
      try {
        const d = await api('/api/review/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewDirs: next }),
        });
        state.config.reviewDirs = d.reviewDirs;
        bt.finish(has
          ? '📤 已移出复习目录: ' + n.rel
          : '📚 已加入复习目录: ' + n.rel + '（复习计划只覆盖该目录）');
      } catch (e) {
        bt.finish((has ? '移出复习目录失败: ' : '加入复习目录失败: ') + e.message, true);
      }
    },
    // 目录名 → 扫描过滤目录（过滤按目录名匹配，同名目录一并过滤）
    async 'toggle-ignore-dir'() {
      const n = window._ctxNode;
      if (!n || !n.rel) return toast('无法识别该目录', true);
      const name = n.rel.split('/').pop();
      const cur = state.config?.index?.ignoreDirs || [];
      if (cur.includes(name)) return toast('该目录名已在扫描过滤目录中');
      const bt = busyToast('正在加入扫描过滤目录并重建索引…');
      try {
        await api('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ index: { ignoreDirs: [...cur, name] } }),
        });
        bt.finish('🚫 已加入扫描过滤目录: ' + name + '（同名目录将不再扫描）');
        await fetchConfig();
        await Promise.all([loadTree(), loadTags(), loadStats()]);
      } catch (e) {
        bt.finish('加入扫描过滤目录失败: ' + e.message, true);
      }
    },
    async 'new-subfolder'() {
      const n = window._ctxNode || { type: 'root', rel: '' };
      const name = await askInput('输入新分类名称：', '新分类');
      if (!name) return;
      const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
      if (!clean) return;
      const { rel: parentRel, dir } = stripDirPrefix(n.rel || '');
      const rel = parentRel ? parentRel + '/' + clean : clean;
      await api('/api/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel, dir }),
      });
      toast('已创建分类: ' + applyDirPrefix(rel, dir));
      await reloadTree();
      expandDir(n.rel);
    },
    async 'new-root'() {
      const name = await askInput('输入根分类名称：', '');
      if (!name) return;
      const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
      if (!clean) return;
      await api('/api/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: clean, dir: '' }),
      });
      toast('已创建根分类: ' + clean);
      await reloadTree();
    },
    async 'delete-folder'() {
      const n = window._ctxNode;
      if (!n || n.type !== 'dir') return;
      if (!(await askConfirm('确定删除空分类？\n' + n.rel, '删除分类'))) return;
      try {
        const { rel, dir } = stripDirPrefix(n.rel);
        await api('/api/folder', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel, dir }),
        });
        toast('已删除分类: ' + n.rel);
        if (state.currentDir === n.rel) state.currentDir = relDir(n.rel);
        await reloadTree();
        selectDir(state.currentDir || '');
      } catch (e) {
        toast(e.message, true);
      }
    },
    'new-note'() {
      const n = window._ctxNode || {};
      state.currentDir = n.type === 'root' ? '' : n.rel;
      if (state.tree) expandNodePath(n.rel);
      newNote();
    },
    edit() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      openNote(n.rel);
      openEditor();
    },
    async 'new-sub-note'() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      const { rel: nRel, dir } = stripDirPrefix(n.rel);
      const base = nRel.replace(/\.md$/i, '');
      const name = await askInput('输入子笔记名称：', '子笔记');
      if (name === null) return;
      const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
      if (!clean) return;
      const rel = base + '/' + clean + '.md';
      const treeRel = applyDirPrefix(rel, dir);
      await api('/api/note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel, content: '# ' + clean + '\n\n', dir }),
      });
      toast('已创建子笔记: ' + treeRel);
      await reloadTree();
      expandNodePath(treeRel);
      state.currentRel = rel;
      state.currentNoteDir = dir;
      await openNote(treeRel);
      openEditor();
    },
    move() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      const { rel } = stripDirPrefix(n.rel);
      state.currentRel = rel;
      openMoveDialog();
    },
    async 'export-pdf'() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      const desktop = window.cognoteDesktop;
      const isDesktop = !!(desktop && typeof desktop.exportPdf === 'function');
      // Web/PWA 必须在用户手势内同步开窗，否则会被浏览器弹窗拦截；
      // 桌面版走 Electron 内置 printToPDF，不需要新窗口。
      const printWin = isDesktop ? null : window.open('', '_blank');
      if (!isDesktop && !printWin) {
        toast('导出需要允许弹窗，请允许本站弹窗后重试', true);
        return;
      }
      const printCss = [
        '@page { margin: 18mm 14mm }',
        '* { box-sizing: border-box }',
        'html,body { margin: 0; padding: 0 }',
        'body { font-family: "Microsoft YaHei","PingFang SC","HarmonyOS Sans SC","Noto Sans CJK SC",sans-serif; color: #1f2328; line-height: 1.75; font-size: 15px; }',
        '.toolbar { position: fixed; top: 12px; right: 16px; z-index: 99; display: flex; gap: 8px; align-items: center; }',
        '.toolbar button { font: 14px/1.6 "Microsoft YaHei",sans-serif; padding: 6px 14px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer; }',
        '.toolbar button:hover { background: #f0f0f0 }',
        '.page { max-width: 840px; margin: 0 auto; padding: 48px 32px 64px; }',
        '.note-path { color: #8a9199; font-size: 13px; margin-bottom: 22px; }',
        'h1,h2,h3,h4,h5,h6 { line-height: 1.4; margin: 1.4em 0 0.6em; font-weight: 600; }',
        'h1 { font-size: 22px } h2 { font-size: 19px; border-bottom: 1px solid #ececec; padding-bottom: 6px }',
        'h3 { font-size: 17px } h4 { font-size: 16px }',
        'p { margin: 0.6em 0 }',
        'a { color: #0366d6; text-decoration: none }',
        'img { max-width: 100%; height: auto }',
        'pre { background: #f6f8fa; border: 1px solid #e4e6ea; border-radius: 6px; padding: 12px 14px; overflow-x: auto; }',
        'pre code { font-family: Consolas,"Courier New",monospace; font-size: 13px; line-height: 1.6; }',
        'code { font-family: Consolas,"Courier New",monospace; background: #f3f4f6; padding: 1px 5px; border-radius: 4px; font-size: 13px; }',
        'pre code { background: none; padding: 0 }',
        'blockquote { margin: 0.8em 0; padding: 6px 16px; border-left: 4px solid #dfe2e5; color: #57606a; background: #fafbfc; }',
        'blockquote p { margin: 0.4em 0 }',
        'table { border-collapse: collapse; margin: 0.8em 0; width: 100%; }',
        'th,td { border: 1px solid #d0d7de; padding: 6px 10px; font-size: 14px; text-align: left; }',
        'th { background: #f6f8fa; font-weight: 600 }',
        'ul,ol { padding-left: 1.6em; margin: 0.5em 0 }',
        'li { margin: 0.25em 0 }',
        'del { color: #8a9199 }',
        'sup { font-size: 0.75em }',
        '.math-block { margin: 0.8em 0; overflow-x: auto; }',
        '@media print { body { font-size: 12pt } .toolbar { display: none } .page { max-width: none; padding: 0 } .note-path { display: block } h2 { page-break-after: avoid } pre,blockquote,table,img { page-break-inside: avoid } }'
      ].join('\n');
      const nRel = stripDirPrefix(n.rel);
      let d;
      try {
        d = await api('/api/note?rel=' + encodeURIComponent(nRel.rel) + (nRel.dir ? '&dir=' + encodeURIComponent(nRel.dir) : ''));
      } catch (e) {
        if (printWin) { try { printWin.close(); } catch { /* 忽略 */ } }
        toast(e.message, true);
        return;
      }
      const title = (d.meta && d.meta.title) || String(n.rel).split('/').pop().replace(/\.md$/i, '');
      // 先把相对图片改写为 /api/file 绝对路径，打印窗口里才能正常显示
      const holder = document.createElement('div');
      holder.innerHTML = renderMarkdown(stripFrontmatter(d.content));
      fixNoteImages(holder, nRel.rel, nRel.dir);
      const baseHref = new URL('.', location.href).href;
      const docHtml =
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<base href="' + esc(baseHref) + '">' +
        '<link rel="stylesheet" href="vendor/katex/katex.min.css">' +
        '<link rel="stylesheet" href="vendor/highlightjs/highlight.js/styles/github.min.css">' +
        '<title>' + esc(title) + '</title><style>' + printCss + '</style></head><body>' +
        (printWin ? '<div class="toolbar"><button onclick="window.focus();window.print();">⬇ 导出 PDF</button></div>' : '') +
        '<div class="page">' +
        // 正文（Markdown）自身通常已包含标题，不再额外插入 note-title，避免重复
        '<div class="note-path">' + esc(n.rel) + '</div>' +
        holder.innerHTML +
        '</div></body></html>';

      // 桌面版：主进程 printToPDF + 系统保存对话框，完全绕开弹窗与打印对话框
      if (isDesktop) {
        const bt = busyToast('正在生成 PDF…');
        try {
          const r = await desktop.exportPdf({ html: docHtml, title, baseUrl: baseHref });
          if (r && r.ok) bt.finish('已导出 PDF：' + r.path);
          else if (r && r.canceled) bt.finish('已取消导出');
          else bt.finish('导出失败：' + ((r && r.error) || '未知错误'), true);
        } catch (e) {
          bt.finish('导出失败：' + (e && e.message ? e.message : e), true);
        }
        return;
      }

      // Web / PWA：保留浏览器打印方案
      if (!printWin) return;
      printWin.document.open();
      printWin.document.write(docHtml);
      printWin.document.close();
      const doPrint = () => { try { printWin.focus(); printWin.print(); } catch (e) { /* 需手动点击导出按钮 */ } };
      if (printWin.document.readyState === 'complete') setTimeout(doPrint, 250);
      else printWin.addEventListener('load', () => setTimeout(doPrint, 250));
    },
    async rename() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      const { rel: oldRel, dir: noteDir } = stripDirPrefix(n.rel);
      const oldName = oldRel.split('/').pop();
      const parentDir = oldRel.includes('/') ? oldRel.slice(0, oldRel.lastIndexOf('/')) : '';
      const base = oldName.replace(/\.md$/i, '');
      const name = await askInput('重命名文件：', base);
      if (name === null) return;
      const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
      if (!clean) return;
      const newName = /\.md$/i.test(clean) ? clean : clean + '.md';
      const to = parentDir ? parentDir + '/' + newName : newName;
      if (to === oldRel) {
        toast('文件名未变化');
        return;
      }
      const treeTo = applyDirPrefix(to, noteDir);
      const bt = busyToast('正在重命名：' + base + ' → ' + newName + ' …');
      try {
        await api('/api/note/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: oldRel, to, dir: noteDir }),
        });
        bt.finish('已重命名 → ' + treeTo);
        await Promise.all([loadTree(), loadTags(), loadStats()]);
        if (state.currentRel === oldRel) await openNote(treeTo);
      } catch (e) {
        bt.finish('重命名失败: ' + e.message, true);
      }
    },
    async 'rename-folder'() {
      await renameFolder();
    },
    async delete() {
      const n = window._ctxNode;
      if (!n || n.type !== 'file') return;
      const subNum = countFiles(n) - 1;
      const msg = subNum > 0
        ? '确定删除该笔记？\n' + n.rel + '\n\n其下还有 ' + subNum + ' 个子笔记，将连同其子笔记目录一并删除！'
        : '确定删除该笔记？\n' + n.rel;
      if (!(await askConfirm(msg, '删除笔记'))) return;
      const { rel: delRel, dir: delDir } = stripDirPrefix(n.rel);
      await api('/api/note/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: delRel, dir: delDir }),
      });
      toast(subNum > 0 ? '已删除（含子笔记）' : '已删除');
      await reloadTree();
      if (state.currentRel === delRel) state.currentRel = null;
      selectDir(state.currentDir || '');
    },
  };

  // 目录树节点 → 磁盘绝对路径（加入复习目录 / 扫描过滤目录时写入配置用）
  function ctxAbsDir(n) {
    if (!n || n.type !== 'dir' || !n.rel) return '';
    const { rel, dir } = stripDirPrefix(n.rel);
    const base = String(dir || state.config?.notesDirs?.[0] || state.config?.notesDir || '').replace(/[\\/]+$/, '');
    if (!base) return '';
    const abs = rel ? base + '/' + rel : base;
    // Windows 盘符路径统一成反斜杠，保证与服务端 path.sep 前缀匹配
    return /^[A-Za-z]:/.test(abs) ? abs.replace(/\//g, '\\') : abs;
  }

  // 目录右键菜单里的「复习目录 / 扫描过滤」项（已在列表中则给出对应移除项）
  function dirCfgMenuItems(rel) {
    if (!rel) return [];
    const abs = ctxAbsDir({ type: 'dir', rel });
    const key = abs && abs.replace(/[\\/]+$/, '');
    const inReview = !!key && (state.config?.reviewDirs || [])
      .some((s) => String(s).trim().replace(/[\\/]+$/, '') === key);
    const name = rel.split('/').pop();
    const inIgnore = (state.config?.index?.ignoreDirs || []).includes(name);
    const out = [];
    if (abs) out.push({ action: 'toggle-review-dir', label: inReview ? '📤 移出复习目录' : '📚 加入复习目录' });
    if (!inIgnore) out.push({ action: 'toggle-ignore-dir', label: '🚫 加入扫描过滤目录' });
    return out.length ? [{ sep: true }, ...out] : [];
  }

  function bindContextMenu() {
    $('#tree').addEventListener('contextmenu', (e) => {
      e.preventDefault();
      hideCtxMenu();
      const node = e.target.closest('.tree-node');
      if (node) {
        const rel = node.dataset.rel;
        const isDir = node.dataset.type === 'dir';
        window._ctxNode = { type: node.dataset.type, rel };
        const isCloud = ctxActions.cloudRelOf(rel) !== null;
        const shareItem = isCloud ? [{ action: 'share', label: '🔗 分享' }] : [];
        const items = isDir
          ? [
              { action: 'new-subfolder', label: '📁 新建子分类' },
              { action: 'new-note', label: '📄 新建笔记' },
              ...(rel ? [{ action: 'rename-folder', label: '✏️ 重命名' }] : []),
              { action: 'reveal', label: '🔗 打开本地位置' },
              ...shareItem,
              ...dirCfgMenuItems(rel),
            ]
          : [
              { action: 'edit', label: '✏️ 编辑' },
              { action: 'new-sub-note', label: '📚 新建子笔记' },
              { action: 'rename', label: '✏️ 重命名' },
              { action: 'move', label: '📁 归类 / 移动' },
              { action: 'export-pdf', label: '📄 导出 PDF' },
              { action: 'reveal', label: '🔗 打开本地位置' },
              ...shareItem,
              { sep: true },
              { action: 'delete', label: '🗑️ 删除', danger: true },
            ];
        if (isDir) {
          const box = document.querySelector('.tree-children[data-parent="' + escAttr(rel) + '"]');
          const isEmpty = !box || box.children.length === 0;
          if (isEmpty) items.push({ sep: true }, { action: 'delete-folder', label: '🗑️ 删除分类（空目录）', danger: true });
        }
        showCtxMenu(e.clientX, e.clientY, items);
      } else {
        window._ctxNode = { type: 'root', rel: '' };
        showCtxMenu(e.clientX, e.clientY, [{ action: 'new-root', label: '📁 新建根分类' }]);
      }
    });
    // 移动端长按 = 右键菜单（iOS/Android 不派发 contextmenu）
    const treeEl = $('#tree');
    let lpTimer = null;
    let lpStart = null;
    let lpFired = false;
    const cancelLongPress = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    treeEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const node = e.target.closest('.tree-node');
      if (!node) return;
      const t = e.touches[0];
      lpStart = { x: t.clientX, y: t.clientY };
      lpFired = false;
      cancelLongPress();
      lpTimer = setTimeout(() => {
        lpTimer = null;
        if (!lpStart) return;
        lpFired = true;
        node.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, view: window,
          clientX: lpStart.x, clientY: lpStart.y,
        }));
      }, 550);
    }, { passive: true });
    treeEl.addEventListener('touchmove', (e) => {
      if (!lpStart || !e.touches.length) return;
      const t = e.touches[0];
      if (Math.abs(t.clientX - lpStart.x) > 10 || Math.abs(t.clientY - lpStart.y) > 10) cancelLongPress();
    }, { passive: true });
    treeEl.addEventListener('touchend', cancelLongPress);
    treeEl.addEventListener('touchcancel', cancelLongPress);
    treeEl.addEventListener('click', (e) => {
      if (!lpFired) return;
      lpFired = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);

    document.addEventListener('click', hideCtxMenu);
    document.addEventListener('contextmenu', (e) => {
      // 在目录树/编辑器内右键由各自处理；仅当右键点击无关区域时收起菜单
      if (!e.target.closest('#tree, #move-tree, #ctx-menu, #vditor-wrap')) hideCtxMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideCtxMenu();
    });
  }

  function expandNodePath(rel) {
    if (!rel) return;
    const parts = rel.split('/');
    let cur = '';
    for (const p of parts.slice(0, -1)) {
      cur = cur ? cur + '/' + p : p;
      const box = document.querySelector('.tree-children[data-parent="' + escAttr(cur) + '"]');
      if (box && box.classList.contains('collapsed')) {
        box.classList.remove('collapsed');
        const arrow = document.querySelector('.tree-node[data-rel="' + escAttr(cur) + '"] .arrow');
        if (arrow) arrow.textContent = '▾';
        ui.expanded.add(cur);
        saveUI();
      }
    }
  }

  function expandDir(rel) {
    if (!rel) return;
    const box = document.querySelector('.tree-children[data-parent="' + escAttr(rel) + '"]');
    if (box && box.classList.contains('collapsed')) {
      box.classList.remove('collapsed');
      const arrow = document.querySelector('.tree-node[data-rel="' + escAttr(rel) + '"] .arrow');
      if (arrow) arrow.textContent = '▾';
      ui.expanded.add(rel);
      saveUI();
    }
  }

  function reloadTree() {
    return loadTree();
  }

  // ---------- tags ----------
  async function loadTags() {
    const d = await api('/api/stats');
    const box = $('#tags');
    box.innerHTML = '';
    for (const [tag, n] of d.stats.topTags) {
      const el = document.createElement('span');
      el.className = 'tag-chip';
      el.innerHTML = esc(tag) + '<span class="n">' + n + '</span>';
      el.title = '点击搜索该标签';
      el.addEventListener('click', () => searchByTag(tag, el));
      box.appendChild(el);
    }
  }

  function searchByTag(tag, el) {
    $('#tags').querySelectorAll('.tag-chip.active').forEach((c) => c.classList.remove('active'));
    if (el) el.classList.add('active');
    state.activeTag = tag;
    runSearch('#' + tag);
  }

  // ---------- note open/view ----------
  // ---------- 多目录前缀处理 ----------
  function stripDirPrefix(treeRel) {
    if (!treeRel || !state.config?.notesDirs?.length) return { rel: treeRel, dir: '' };
    const dirs = state.config.notesDirs || [];
    // 只有多目录模式下 /api/tree 才会给节点加目录名前缀，单目录模式没有前缀可剥离
    if (dirs.length < 2) return { rel: treeRel, dir: '' };
    for (const dir of dirs) {
      const dirName = dir.replace(/^.*[/\\]/, '');
      if (treeRel === dirName) return { rel: '', dir };
      if (treeRel.startsWith(dirName + '/')) return { rel: treeRel.slice(dirName.length + 1), dir };
    }
    return { rel: treeRel, dir: '' };
  }

  function noteApiUrl(base, rel) {
    const d = state.currentNoteDir || '';
    return base + '?rel=' + encodeURIComponent(rel || state.currentRel) + (d ? '&dir=' + encodeURIComponent(d) : '');
  }

  // 当前编辑笔记所属目录（上传附件时用于决定存放位置）
  function currentUploadDir() {
    return state.currentNoteDir || stripDirPrefix(state.currentDir || '').dir || '';
  }

  // ---------- 复习计划管理 ----------
  async function checkReviewEnrollStatus(rel) {
    try {
      const d = await api('/api/review/status?rel=' + encodeURIComponent(rel));
      return d.enrolled;
    } catch {
      return false;
    }
  }

  async function updateReviewEnrollButton(rel) {
    const btn = $('#btn-review-enroll');
    if (!btn || !rel) return;
    const enrolled = await checkReviewEnrollStatus(rel);
    btn.textContent = enrolled ? '📚 移出复习' : '📚 加入复习';
    btn.title = enrolled ? '从复习计划中移除' : '加入复习计划';
    btn.dataset.enrolled = enrolled ? 'true' : 'false';
  }

  async function toggleReviewEnroll(rel) {
    if (!rel) return;
    try {
      const enrolled = await checkReviewEnrollStatus(rel);
      if (enrolled) {
        await api('/api/review/unenroll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel }),
        });
        toast('已从复习计划中移除');
      } else {
        await api('/api/review/enroll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel }),
        });
        toast('已加入复习计划');
      }
      await updateReviewEnrollButton(rel);
    } catch (e) {
      toast('操作失败: ' + e.message, true);
    }
  }

  // 图片相对路径解析：把笔记中的相对图片路径（如 figures/x.png）解析为
  // 相对笔记所在目录的 posix 路径（供 /api/file?rel= 使用）。
  // 返回 null 表示无需改写（外链/绝对路径/data:/锚点等）。
  function resolveRelImgSrc(src, noteRel) {
    if (!src) return null;
    const s = String(src).trim();
    if (!s) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // http: / data: / blob: / C:
    if (s.charAt(0) === '/' || s.charAt(0) === '#') return null; // /api/file、站点绝对、锚点
    let p = s.split(/[?#]/)[0].replace(/\\/g, '/');
    try { p = decodeURIComponent(p); } catch (e) { /* 保留原样 */ }
    const base = noteRel && noteRel.includes('/') ? noteRel.slice(0, noteRel.lastIndexOf('/') + 1) : '';
    const segs = [];
    for (const seg of (base + p).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { segs.pop(); continue; }
      segs.push(seg);
    }
    return segs.length ? segs.join('/') : null;
  }

  // 把容器内相对图片 src 改写为 /api/file?rel=（仅显示层，不改动 markdown 源）
  function fixNoteImages(root, noteRel, dir) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src') || '';
      const rel2 = resolveRelImgSrc(src, noteRel);
      if (!rel2) return;
      img.setAttribute('src', '/api/file?rel=' + encodeURIComponent(rel2) + (dir ? '&dir=' + encodeURIComponent(dir) : ''));
    });
  }

  async function openNote(treeRel) {
    closeMobileSidebar();
    const { rel, dir } = stripDirPrefix(treeRel);
    state.currentRel = rel;
    state.currentNoteDir = dir;
    state.editing = false;
    $('#search-results').classList.add('hidden');
    $('#editor').classList.add('hidden');
    $('#viewer').classList.remove('hidden');
    $('#tree').querySelectorAll('.tree-node.active').forEach((n) => n.classList.remove('active'));
    $('#tree').querySelector('.tree-node.file[data-rel="' + escAttr(treeRel) + '"]')?.classList.add('active');
    const fileUrl = '/api/file?rel=' + encodeURIComponent(rel) + (dir ? '&dir=' + encodeURIComponent(dir) : '');
    state.currentDir = relDir(treeRel);
    $('#note-path').textContent = treeRel;
    $('#note-tags').innerHTML = '';
    // PDF
    if (/\.pdf$/i.test(treeRel)) {
      $('#note-body').innerHTML =
        '<div class="pdf-viewer">' +
        '<iframe src="' + fileUrl + '" title="' + esc(treeRel) + '" allow="fullscreen"></iframe>' +
        '</div>';
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // 图片
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(treeRel)) {
      $('#note-body').innerHTML = '<div style="padding:16px;text-align:center"><img src="' + fileUrl + '" alt="' + esc(treeRel) + '" style="max-width:100%;height:auto;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.1)"></div>';
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // 文本文件
    if (/\.txt$/i.test(treeRel)) {
      try {
        const r = await fetch(fileUrl);
        if (!r.ok) throw new Error((await r.text()) || 'HTTP ' + r.status);
        const text = await r.text();
        $('#note-body').innerHTML = '<pre style="background:var(--code-bg);padding:16px;border-radius:8px;overflow-x:auto;line-height:1.6;font-size:14px;white-space:pre-wrap;word-break:break-word">' + esc(text) + '</pre>';
      } catch (e) {
        $('#note-body').innerHTML = '<p class="empty" style="color:var(--danger)">' + esc(noteReadError(e)) + '</p>';
      }
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // 代码文件
    if (/\.(js|jsx|ts|tsx|mjs|cjs|py|c|cpp|h|hpp|java|go|rs|sh|bash|zsh|json|yaml|yml|toml|xml|html|htm|css|scss|less|sql|csv|log|env|vue|svelte|rb|php|swift|kt|scala|lua|r|pl|ex|exs|erl|hs|ml|fs|clj|lisp|el|vim|proto|graphql|gql|tf|hcl|ini|cfg|conf|properties|gradle|cmake|makefile|mk)$/i.test(treeRel)) {
      try {
        const r = await fetch(fileUrl);
        if (!r.ok) throw new Error((await r.text()) || 'HTTP ' + r.status);
        const text = (await r.text()).replace(/\s+$/, '');
        const ext = treeRel.split('.').pop().toLowerCase();
        const langMap = { js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', h: 'c', hpp: 'cpp', rb: 'ruby', ex: 'elixir', exs: 'elixir', hs: 'haskell', clj: 'clojure', gql: 'graphql', tf: 'hcl', hcl: 'hcl', makefile: 'makefile', mk: 'makefile' };
        const lang = langMap[ext] || ext;
        let highlighted = esc(text);
        if (typeof hljs === 'undefined') {
          try { await ensureHljs(); } catch { /* 用纯文本显示 */ }
        }
        if (typeof hljs !== 'undefined') {
          try {
            if (hljs.getLanguage(lang)) {
              highlighted = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
            } else {
              highlighted = hljs.highlightAuto(text).value;
            }
          } catch {}
        }
        const lines = highlighted.split('\n');
        const lineNumbers = lines.map((_, i) => '<span class="code-line-num">' + (i + 1) + '</span>').join('\n');
        const codeContent = lines.join('\n');
        $('#note-body').innerHTML =
          '<div class="code-viewer">' +
          '<div class="code-header">' +
          '<span class="code-filename">' + esc(treeRel.split('/').pop()) + '</span>' +
          '<span class="code-lang">' + lang.toUpperCase() + '</span>' +
          '</div>' +
          '<div class="code-body">' +
          '<pre class="code-lines"><code>' + lineNumbers + '</code></pre>' +
          '<pre class="code-content"><code class="hljs language-' + lang + '">' + codeContent + '</code></pre>' +
          '</div></div>';
      } catch (e) {
        $('#note-body').innerHTML = '<p class="empty" style="color:var(--danger)">' + esc(noteReadError(e)) + '</p>';
      }
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // draw.io 原生文件（.drawio / .draw.io）：内置编辑器查看 + 自动保存
    if (/\.(drawio|draw\.io)$/i.test(treeRel)) {
      $('#note-body').innerHTML =
        '<div class="drawio-file-viewer">' +
        '<iframe src="/drawio-file.html?rel=' + encodeURIComponent(rel) + (dir ? '&dir=' + encodeURIComponent(dir) : '') + '" title="' + escAttr(treeRel) + '"></iframe>' +
        '</div>';
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // Office 文档等其它文件：提供下载链接
    if (!/\.md$/i.test(treeRel)) {
      $('#note-body').innerHTML =
        '<div style="padding:40px;text-align:center;color:var(--muted)">' +
        '<div style="font-size:48px;margin-bottom:16px">📄</div>' +
        '<div style="font-size:16px;margin-bottom:8px;font-weight:600">' + esc(treeRel) + '</div>' +
        '<a href="' + fileUrl + '" target="_blank" style="display:inline-block;padding:10px 24px;background:var(--accent);color:#fff;border-radius:8px;text-decoration:none;font-size:15px">⬇ 下载 / 在新标签页中打开</a>' +
        '</div>';
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      return;
    }
    // Markdown 笔记
    try {
      const d = await api('/api/note?rel=' + encodeURIComponent(rel) + (dir ? '&dir=' + encodeURIComponent(dir) : ''));
      const tags = d.meta?.tags || [];
      $('#note-tags').innerHTML = tags.length
        ? tags.map((t) => '<span class="tag-chip">' + esc(t) + '</span>').join('')
        : '';
      $('#note-body').innerHTML = renderMarkdown(stripFrontmatter(d.content));
      fixNoteImages($('#note-body'), rel, dir);
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
      renderCover();
      syncSelection();
      showReviewPanel(state.reviewMode);
      state.reviewMode = false;
      updateReviewEnrollButton(rel);
    } catch (e) {
      $('#note-body').innerHTML = '<p class="empty" style="color:var(--danger)">' + esc(noteReadError(e)) + '</p>';
      ui.view = { type: 'note', rel: treeRel };
      saveUI();
    }
  }

  function selectDir(dirRel) {
    state.currentRel = null;
    state.prevRel = null;
    state.prevNoteDir = '';
    state.currentNoteDir = stripDirPrefix(dirRel || '').dir;
    $('#search-results').classList.add('hidden');
    $('#editor').classList.add('hidden');
    $('#viewer').classList.remove('hidden');
    $('#note-tags').innerHTML = '';
    $('#note-path').textContent = dirRel || '(根目录)';

    // 显示加载中
    $('#note-body').innerHTML = '<p class="empty">加载中…</p>';

    // 用已加载的目录树渲染文件列表（避免再拉一次 /api/tree）；
    // 大库根目录可能有上千篇，列表只渲染前 300 篇，其余用搜索/子目录查看。
    const FILE_LIST_LIMIT = 300;
    const renderList = (tree) => {
      const node = findNode(tree, dirRel);
      if (!node) {
        $('#note-body').innerHTML =
          '<p class="empty">📁 分类：<b>' + esc(dirRel || '(根目录)') + '</b><br>' +
          '目录不存在</p>';
        return;
      }
      const allFiles = collectFiles(node);
      if (allFiles.length === 0) {
        $('#note-body').innerHTML =
          '<p class="empty">📁 分类：<b>' + esc(dirRel || '(根目录)') + '</b><br>' +
          '该目录下暂无文档</p>';
        return;
      }
      const files = allFiles.slice(0, FILE_LIST_LIMIT);
      let html = '<div class="file-list"><table><thead><tr><th>文档名称</th><th>大小</th><th>修改时间</th></tr></thead><tbody>';
      for (const f of files) {
        const size = formatSize(f.size);
        const time = formatTime(f.mtimeMs);
        html += '<tr data-rel="' + escAttr(f.relPath) + '" style="cursor:pointer">' +
          '<td>' + esc(f.name) + '</td>' +
          '<td style="text-align:right;white-space:nowrap">' + size + '</td>' +
          '<td style="white-space:nowrap">' + time + '</td>' +
          '</tr>';
      }
      html += '</tbody></table></div>';
      if (allFiles.length > FILE_LIST_LIMIT) {
        html += '<p class="empty">共 ' + allFiles.length + ' 篇，仅显示前 ' + FILE_LIST_LIMIT +
          ' 篇；可用左侧子目录或全文搜索定位。</p>';
      }
      $('#note-body').innerHTML = html;

      // 点击行打开文档
      $('#note-body').querySelectorAll('.file-list tbody tr').forEach((tr) => {
        tr.addEventListener('click', () => openNote(tr.dataset.rel));
      });
    };
    if (state.tree) {
      renderList(state.tree);
    } else {
      api('/api/tree').then((d) => { state.tree = d.tree; renderList(d.tree); }).catch((e) => {
        $('#note-body').innerHTML = '<p class="empty" style="color:var(--danger)">加载失败：' + esc(e.message) + '</p>';
      });
    }

    ui.view = { type: 'dir', rel: dirRel || '' };
    saveUI();
    renderCover();
    syncSelection();
  }

  function findNode(node, targetRel) {
    if (!node) return null;
    if (node.relPath === targetRel) return node;
    for (const c of node.children || []) {
      const found = findNode(c, targetRel);
      if (found) return found;
    }
    return null;
  }

  function collectFiles(node) {
    const out = [];
    for (const c of node.children || []) {
      if (c.type === 'file') {
        out.push({ name: c.name, relPath: c.relPath, size: c.size || 0, mtimeMs: c.mtimeMs || 0 });
      } else if (c.type === 'dir') {
        out.push(...collectFiles(c));
      }
    }
    return out;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function formatTime(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
      ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  // ---------- 复习评分浮动面板 ----------
  function showReviewPanel(show) {
    const panel = $('#review-score-panel');
    if (!panel) return;
    if (show && state.currentRel) {
      panel.classList.remove('hidden');
    } else {
      panel.classList.add('hidden');
    }
  }

  async function markReview(quality) {
    if (!state.currentRel) return;
    try {
      await api('/api/review/mark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel, quality }),
      });
      const labels = ['完全不记得', '几乎忘了', '勉强记得', '基本记得', '很熟悉', '完美掌握'];
      toast('已标记：' + labels[quality] + '（' + quality + '/5）');
    } catch (e) {
      toast('标记失败: ' + e.message, true);
    }
    $('#review-score-panel').classList.add('hidden');
  }

  // ---------- 标题目录（封面）----------
  function renderCover() {
    const box = $('#viewer-cover');
    const body = $('#note-body');
    if (!box || !body) return;
    const heads = body.querySelectorAll('h1,h2,h3,h4,h5,h6');
    if (!heads.length) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }
    box.innerHTML =
      '<div class="cover-title">📑 目录</div>' +
      Array.prototype.map.call(heads, (h) => {
        const lv = parseInt(h.tagName.charAt(1), 10);
        return '<a class="cover-item lv' + lv + '" href="#' + escAttr(h.id) + '" data-target="' + escAttr(h.id) + '">' + esc(h.textContent) + '</a>';
      }).join('');
    box.classList.toggle('hidden', !ui.coverOn);
  }

  function applyCover() {
    $('#btn-cover').classList.toggle('active', ui.coverOn);
    renderCover();
  }

  function syncSelection() {
    // 当前笔记 + 同目录笔记作为 AI 上下文
    if (state.currentRel) {
      const dir = relDir(state.currentRel);
      state.selectedRels = collectRelsInDir(state.tree, dir);
    } else if (state.currentDir !== null) {
      state.selectedRels = collectRelsInDir(state.tree, state.currentDir || '');
    } else {
      state.selectedRels = [];
    }
  }

  function collectRelsInDir(node, dirRel) {
    const out = [];
    if (!node) return out;
    if (node.type === 'file') {
      const inDir = dirRel === '' || node.relPath.startsWith(dirRel + '/');
      if (inDir) out.push(node.relPath);
      // 子笔记属于其所在目录，递归收集
      (node.children || []).forEach((c) => out.push(...collectRelsInDir(c, dirRel)));
      return out;
    }
    if (node.type === 'dir') {
      const isRoot = node.relPath === '';
      const isExact = node.relPath === dirRel;
      const isAncestor = dirRel.startsWith(node.relPath + '/');
      if (isRoot || isExact || isAncestor) {
        for (const c of node.children) out.push(...collectRelsInDir(c, dirRel));
      }
      return out;
    }
    return out;
  }

  function stripFrontmatter(content) {
    const m = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    return m ? content.slice(m[0].length) : content;
  }

  // ---------- editor ----------
  let vditor = null;

  let monacoEditor = null;
  let monacoReady = false;
  const CODE_FILE_RE = /\.(js|jsx|ts|tsx|mjs|cjs|py|c|cpp|h|hpp|java|go|rs|sh|bash|zsh|json|yaml|yml|toml|xml|html|htm|css|scss|less|sql|csv|log|env|vue|svelte|rb|php|swift|kt|scala|lua|r|pl|ex|exs|erl|hs|ml|fs|clj|lisp|el|vim|proto|graphql|gql|tf|hcl|ini|cfg|conf|properties|gradle|cmake|makefile|mk)$/i;
  const DRAWIO_FILE_RE = /\.(drawio|draw\.io)$/i;

  function isCodeFile(rel) {
    return CODE_FILE_RE.test(rel);
  }

  function getLangFromExt(rel) {
    const ext = rel.split('.').pop().toLowerCase();
    const map = { js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp', java: 'java', go: 'go', rs: 'rust', sh: 'shell', bash: 'shell', zsh: 'shell', json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', xml: 'xml', html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less', sql: 'sql', rb: 'ruby', php: 'php', swift: 'swift', kt: 'kotlin', scala: 'scala', lua: 'lua', r: 'r', pl: 'perl', ex: 'elixir', exs: 'elixir', hs: 'haskell', clj: 'clojure', vue: 'html', svelte: 'html', proto: 'protobuf', graphql: 'graphql', gql: 'graphql', tf: 'hcl', hcl: 'hcl', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'properties', makefile: 'makefile', mk: 'makefile' };
    return map[ext] || ext;
  }

  function extractImageUrls(text) {
    const urls = new Set();
    const re = /!\[.*?\]\((\/api\/file\?rel=_attachments[^)]+)\)/g;
    let m;
    while ((m = re.exec(text))) urls.add(m[1]);
    return urls;
  }

  async function cleanupRemovedImages(oldContent, newContent) {
    const oldUrls = extractImageUrls(oldContent);
    const newUrls = extractImageUrls(newContent);
    for (const url of oldUrls) {
      if (!newUrls.has(url)) {
        const rel = decodeURIComponent(url.split('rel=')[1]);
        try {
          await fetch('/api/attachment', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rel }),
          });
        } catch {}
      }
    }
  }

  function ensureMonaco() {
    if (monacoReady && monacoEditor) return Promise.resolve(monacoEditor);
    return new Promise((resolve, reject) => {
      function loadMonacoLoader(cb) {
        if (typeof window.require !== 'undefined' && window.require.config) { cb(); return; }
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs/loader.js';
        s.onload = cb;
        s.onerror = () => reject(new Error('Monaco loader 加载失败'));
        document.head.appendChild(s);
      }
      loadMonacoLoader(() => {
        window.require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs' } });
        window.require(['vs/editor/editor.main'], () => {
          monacoReady = true;
          resolve();
        }, reject);
      });
    });
  }

  async function openCodeEditor() {
    if (!state.currentRel) return toast('请先选择一篇笔记', true);
    state.editing = true;
    $('#viewer').classList.add('hidden');
    $('#search-results').classList.add('hidden');
    $('#editor').classList.add('hidden');
    $('#code-editor-section').classList.remove('hidden');

    const lang = getLangFromExt(state.currentRel);
    $('#code-editor-lang').textContent = lang.toUpperCase();

    try {
      await ensureMonaco();
      const d = await api(noteApiUrl('/api/note'));
      const container = document.getElementById('monaco-editor-container');
      if (monacoEditor) {
        monacoEditor.dispose();
        monacoEditor = null;
      }
      monacoEditor = monaco.editor.create(container, {
        value: d.content,
        language: lang,
        theme: monacoThemeName(),
        fontSize: 14,
        fontFamily: 'Consolas, "SF Mono", "Fira Code", "Courier New", monospace',
        minimap: { enabled: true },
        scrollBeyondLastLine: false,
        wordWrap: 'on',
        lineNumbers: 'on',
        renderLineHighlight: 'all',
        automaticLayout: true,
        tabSize: 2,
        insertSpaces: true,
        folding: true,
        bracketPairColorization: { enabled: true },
        smoothScrolling: true,
        cursorBlinking: 'smooth',
        cursorSmoothCaretAnimation: 'on',
      });
      monacoEditor.focus();
    } catch (e) {
      toast('编辑器加载失败: ' + e.message, true);
      cancelCodeEdit();
    }
  }

  async function saveCodeFile() {
    if (!state.currentRel || !monacoEditor) return;
    try {
      const content = monacoEditor.getValue();
      await api('/api/note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel, content, dir: state.currentNoteDir || '' }),
      });
      toast('已保存: ' + state.currentRel);
      await openCurrentNote();
    } catch (e) {
      toast('保存失败: ' + e.message, true);
    }
  }

  function cancelCodeEdit() {
    state.editing = false;
    $('#code-editor-section').classList.add('hidden');
    if (monacoEditor) {
      monacoEditor.dispose();
      monacoEditor = null;
    }
    if (state.currentRel) openCurrentNote();
  }

  // ---------- 编辑器：Cherry Markdown（变量名 vditor 为历史遗留，对外接口保持兼容） ----------
  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const old = document.querySelector('script[data-edl="' + src + '"]');
      if (old) {
        if (old._done) { resolve(); return; }
        old.addEventListener('load', resolve);
        old.addEventListener('error', () => reject(new Error('加载失败: ' + src)));
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.dataset.edl = src;
      s.onload = () => { s._done = true; resolve(); };
      s.onerror = () => reject(new Error('加载失败: ' + src));
      document.head.appendChild(s);
    });
  }

  function loadCssOnce(href) {
    if (document.querySelector('link[data-edl="' + href + '"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = href;
    l.dataset.edl = href;
    document.head.appendChild(l);
  }

  // 代码高亮按需加载：只在打开代码文件时拉取（1MB，避免拖慢首屏）
  let hljsPromise = null;
  function ensureHljs() {
    if (typeof window.hljs !== 'undefined') return Promise.resolve();
    if (!hljsPromise) {
      hljsPromise = loadScriptOnce('vendor/highlightjs/highlight.js/highlight.min.js')
        .then(() => loadScriptOnce('vendor/highlightjs/highlight.js/third-languages.js'))
        .catch((e) => { hljsPromise = null; throw e; });
    }
    return hljsPromise;
  }

  function cherryThemeName() {
    return resolveTheme() === 'dark' ? 'dark' : 'default';
  }

  // 图片相对路径 → /api/file（Cherry 渲染图片 URL 都会过这里，编辑器与预览一致）
  function cherryUrlProcessor(url, srcType) {
    // Cherry 对大体积 base64（drawio 图片等）先替换为 bigDataBegin…bigDataEnd 占位符，
    // 占位符不是真实路径，必须原样返回（否则会被误拼成 /api/file?rel=…）
    if (!url || /bigDataBegin|bigDataEnd/.test(String(url))) return url;
    if (srcType !== 'image' || /^(https?:|data:|blob:|\/|#)/.test(url)) return url;
    const rel2 = resolveRelImgSrc(url, state.currentRel);
    if (!rel2) return url;
    return '/api/file?rel=' + encodeURIComponent(rel2) +
      (state.currentNoteDir ? '&dir=' + encodeURIComponent(state.currentNoteDir) : '');
  }

  // 粘贴 / 拖拽 / 工具栏上传图片（Cherry fileUpload 回调，签名 callback(url)）
  async function cherryFileUpload(file, callback) {
    try {
      const formData = new FormData();
      formData.append('file', file);
      const upDir = currentUploadDir();
      if (upDir) formData.append('dir', upDir);
      const res = await fetch('/api/upload', { method: 'POST', body: formData });
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) throw new Error('上传失败（服务器返回非 JSON 响应）');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '上传失败');
      toast('已上传: ' + (file.name || '图片'));
      callback(data.url);
    } catch (err) {
      toast('图片上传失败: ' + err.message, true);
      callback('');
    }
  }

  function ensureVditor() {
    if (vditor) return Promise.resolve(vditor);
    return new Promise(async (resolve, reject) => {
      try {
        loadCssOnce('vendor/cherry/dist/cherry-markdown.min.css');
        loadCssOnce('vendor/cherry/dist/cherry-markdown.markdown.min.css');
        loadCssOnce('vendor/katex/katex.min.css');
        await loadScriptOnce('vendor/katex/katex.min.js');
        await loadScriptOnce('vendor/cherry/dist/cherry-markdown.min.js');
        const Cherry = window.Cherry;
        if (!Cherry) throw new Error('Cherry 未加载（vendor/cherry 缺失？）');

        const el = document.getElementById('vditor-wrap');
        el.innerHTML = '';

        const cherry = new Cherry({
          id: 'vditor-wrap',
          value: '',
          locale: 'zh_CN',
          externals: { katex: window.katex },
          themeSettings: { mainTheme: cherryThemeName(), codeBlockTheme: 'default', inlineCodeTheme: 'red' },
          // 手机上默认只显示编辑区（双栏在窄屏无法使用），需要预览时点工具栏「预览」切换
          editor: { defaultModel: isMobileLayout() ? 'editOnly' : 'edit&preview' },
          engine: {
            global: { urlProcessor: cherryUrlProcessor },
            syntax: {
              mathBlock: { engine: 'katex' },
              inlineMath: { engine: 'katex' },
              table: { selfClosing: true },
            },
          },
          toolbars: {
            toolbar: ['bold', 'italic', 'strikethrough', '|', 'color', 'header', '|',
              'list', 'checklist', '|',
              'table', 'image', 'link', 'drawIo', 'formula', 'code', 'hr', 'toc', '|',
              'search', 'togglePreview'],
            bubble: ['bold', 'italic', 'underline', 'strikethrough', 'sub', 'sup', 'quote', '|', 'size', 'color'],
            float: ['h1', 'h2', 'h3', '|', 'checklist', 'quote', 'table', 'code'],
          },
          fileUpload: cherryFileUpload,
          drawioIframeUrl: 'vendor/drawio/drawio_demo.html',
          drawioIframeStyle: 'border: none; width: 100%; height: 100%;',
          event: {
            afterInit() { wireCherrySelectionAi(); },
          },
        });

        vditor = {
          _editor: cherry,
          getValue() { try { return cherry.getMarkdown(); } catch { return ''; } },
          setValue(md) { try { cherry.setMarkdown(md || ''); } catch (e) { console.error('setMarkdown 失败', e); } },
          insertValue(md) { try { cherry.insert(md, false, false, true); } catch (e) { console.error('insert 失败', e); } },
          setThemeName(name) { try { cherry.setTheme(name); } catch { /* ignore */ } },
        };
        // afterInit 可能先于 DOM 就绪，补一次（幂等）
        setTimeout(wireCherrySelectionAi, 300);
        resolve(vditor);
      } catch (e) {
        reject(e);
      }
    });
  }

  // ---------- 选区 AI 助手（CodeMirror 视图适配） ----------
  function cherryCmView() {
    try {
      const c = vditor && vditor._editor;
      return c && typeof c.getCodeMirror === 'function' ? c.getCodeMirror() : null;
    } catch { return null; }
  }

  function captureSelInfo() {
    const view = cherryCmView();
    if (!view || !view.state) return null;
    try {
      const sel = view.state.selection.main;
      if (sel.empty) return null;
      const text = view.state.sliceDoc(sel.from, sel.to);
      if (!text.trim()) return null;
      const c1 = view.coordsAtPos(sel.from);
      const c2 = view.coordsAtPos(sel.to);
      if (!c1 || !c2) return null;
      return {
        from: sel.from,
        to: sel.to,
        text,
        rect: {
          left: Math.min(c1.left, c2.left),
          right: Math.max(c1.right, c2.right),
          top: Math.min(c1.top, c2.top),
          bottom: Math.max(c1.bottom, c2.bottom),
        },
      };
    } catch {
      return null;
    }
  }

  function wireCherrySelectionAi() {
    const dom = document.querySelector('#vditor-wrap .cm-editor');
    if (!dom || dom._aiWired) return;
    dom._aiWired = true;
    // 右键按下时快照选区（捕获阶段：先于编辑器的 mousedown 处理）
    dom.addEventListener('mousedown', (e) => {
      if (e.button === 2) window._aiSel = captureSelInfo();
    }, true);
    dom.addEventListener('contextmenu', (e) => {
      const info = captureSelInfo() || window._aiSel;
      window._aiSel = null;
      hideCtxMenu();
      if (!info) return; // 无选区：保留浏览器默认菜单
      e.preventDefault();
      window._aiSel = info;
      showCtxMenu(e.clientX, e.clientY, [
        { action: 'ai-explain', label: '✨ AI 解释与扩展' },
        { action: 'ai-rewrite', label: '✨ AI 改写润色' },
      ]);
    });
  }

  // ---------- AI 选区助手弹层 ----------
  const assist = { action: '', text: '', from: 0, to: 0, rect: null, markdown: '', wired: false, reqId: 0 };

  function positionAssistPop() {
    const pop = $('#ai-assist-pop');
    if (!pop || pop.classList.contains('hidden') || !assist.rect || !assist.text) return;
    const rect = assist.rect;
    const w = pop.offsetWidth || 452;
    const h = pop.offsetHeight || 200;
    const maxH = window.innerHeight - 20;
    let x = Math.min(rect.left, window.innerWidth - w - 10);
    let y;
    if (rect.bottom + 10 + h <= window.innerHeight - 10) {
      y = rect.bottom + 10; // 首选：选区下方
    } else if (rect.top - h - 10 >= 10) {
      y = rect.top - h - 10; // 次选：选区上方
    } else {
      y = window.innerHeight - Math.min(h, maxH) - 10; // 上下都放不下：贴视口底
    }
    pop.style.left = Math.max(10, x) + 'px';
    pop.style.top = Math.max(10, y) + 'px';
  }

  function hideAssistPop() {
    const pop = $('#ai-assist-pop');
    if (pop) pop.classList.add('hidden');
    assist.reqId++; // 使进行中的请求失效
  }

  function bindAssistPop() {
    if (assist.wired) return;
    assist.wired = true;
    const pop = $('#ai-assist-pop');
    $('#aap-close').addEventListener('click', hideAssistPop);
    pop.querySelectorAll('.aap-btn').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const act = btn.dataset.aap;
        if (act === 'regen') {
          runAssist(assist.action);
          return;
        }
        if (act === 'copy') {
          try {
            await navigator.clipboard.writeText(assist.markdown);
            toast('已复制结果');
          } catch (e) {
            toast('复制失败: ' + e.message, true);
          }
          return;
        }
        if (!assist.markdown) return;
        const view = cherryCmView();
        if (!view) { toast('编辑器未就绪', true); return; }
        // 选区防漂移：确认原文未变
        let cur = '';
        try { cur = view.state.sliceDoc(assist.from, assist.to); } catch (e) { /* ignore */ }
        if (cur !== assist.text) {
          toast('选区内容已变化，请重新选择', true);
          hideAssistPop();
          return;
        }
        if (act === 'replace') {
          view.dispatch({ changes: { from: assist.from, to: assist.to, insert: assist.markdown } });
          toast('已用 AI 结果替换选中内容');
        } else if (act === 'insert') {
          view.dispatch({ changes: { from: assist.to, to: assist.to, insert: '\n\n' + assist.markdown } });
          toast('已插入到选区下方');
        }
        hideAssistPop();
      })
    );
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideAssistPop();
    });
    window.addEventListener('scroll', positionAssistPop, true);
    window.addEventListener('resize', positionAssistPop);
    // 编辑器关闭时自动收起弹出层与菜单
    const edEl = $('#editor');
    if (edEl && !edEl._aiObs) {
      edEl._aiObs = true;
      new MutationObserver(() => {
        if (edEl.classList.contains('hidden')) {
          hideAssistPop();
          hideCtxMenu();
        }
      }).observe(edEl, { attributes: true, attributeFilter: ['class'] });
    }
  }

  async function runAssist(action) {
    const sel = window._aiSel;
    if (!sel) {
      toast('请先选择内容', true);
      return;
    }
    assist.action = action;
    assist.text = sel.text;
    assist.from = sel.from;
    assist.to = sel.to;
    assist.rect = sel.rect;
    assist.markdown = '';
    bindAssistPop();
    const pop = $('#ai-assist-pop');
    const bodyEl = $('#aap-body');
    $('#aap-title').textContent = action === 'rewrite' ? '✨ AI 改写润色' : '✨ AI 解释与扩展';
    $('#aap-status').textContent = '';
    bodyEl.classList.add('aap-loading');
    bodyEl.innerHTML = '<div class="aap-placeholder">正在生成，请稍候…</div>';
    pop.classList.remove('hidden');
    positionAssistPop();
    const reqId = ++assist.reqId;
    try {
      const d = await api('/api/ai/assist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, text: assist.text, title: $('#edit-title').value || '' }),
      });
      if (reqId !== assist.reqId) return; // 已关闭或重新发起
      assist.markdown = String(d.content || '');
      const html = window.renderMarkdown ? renderMarkdown(assist.markdown) : '<p>' + esc(assist.markdown) + '</p>';
      bodyEl.classList.remove('aap-loading');
      bodyEl.innerHTML = html;
      $('#aap-status').textContent = '完成 · ' + assist.markdown.length + ' 字';
      positionAssistPop();
    } catch (e) {
      if (reqId !== assist.reqId) return;
      bodyEl.classList.remove('aap-loading');
      bodyEl.innerHTML = '<div class="aap-placeholder error">' + esc(e.message) + '</div>';
      $('#aap-status').textContent = '失败';
    }
  }

  ctxActions['ai-explain'] = () => runAssist('explain');
  ctxActions['ai-rewrite'] = () => runAssist('rewrite');


  function openEditor() {
    if (!state.currentRel && !state.currentDir) {
      toast('请先选择一篇笔记或分类', true);
      return;
    }
    // draw.io 原生文件在预览区内置编辑器里改，避免被当成 Markdown 打开
    if (state.currentRel && DRAWIO_FILE_RE.test(state.currentRel)) {
      toast('draw.io 文件已在预览区打开，直接在画布上编辑（自动保存）');
      return;
    }
    // 代码文件使用 Monaco Editor
    if (state.currentRel && isCodeFile(state.currentRel)) {
      openCodeEditor();
      return;
    }
    state.editing = true;
    $('#viewer').classList.add('hidden');
    $('#search-results').classList.add('hidden');
    $('#editor').classList.remove('hidden');
    $('#code-editor-section').classList.add('hidden');

    $('#vditor-wrap').classList.remove('hidden');

    ensureVditor().then(() => {
      if (state.currentRel) {
        api(noteApiUrl('/api/note')).then((d) => {
          const fm = parseFrontmatter(d.content);
          $('#edit-title').value = fm.title || '';
          $('#edit-tags').value = (fm.tags || []).join(', ');
          vditor.setValue(fm.body);
        }).catch((e) => {
          toast('读取笔记失败: ' + e.message, true);
        });
      } else {
        $('#edit-title').value = '';
        $('#edit-tags').value = '';
        vditor.setValue('# 新笔记\n\n');
        $('#edit-title').focus();
      }
    }).catch((e) => {
      toast('编辑器加载失败: ' + e.message, true);
      const loading = document.getElementById('editor-loading');
      if (loading) loading.innerHTML = '<div class="editor-loading-text">编辑器加载失败</div>';
    });
  }

  function parseFrontmatter(content) {
    const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    let body = content;
    let fm = '';
    if (m) {
      fm = m[1];
      body = content.slice(m[0].length);
    }
    const tm = fm.match(/^tags:\s*\[?([^\]]*?)\]?$/m);
    const tags = tm
      ? tm[1]
          .split(/[,，\s]+/)
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean)
      : [];
    // 从正文提取首个一级标题作为标题
    const titleMatch = body.match(/^\s*#\s+(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : '';
    return { title, tags, body };
  }

  function normalizeMarkdownForSave(src) {
    if (typeof src !== 'string' || !src) return src || '';
    if (window.normalizeMarkdownSource) return window.normalizeMarkdownSource(src);
    let t = src.replace(/\r\n?/g, '\n');
    t = t.replace(/[ \t]*\^\^[ \t]*/g, '');
    t = t.replace(/(`{3,}|`{2})(?=\s*$)/gm, (m) => (m.length === 2 ? '' : m));
    t = t.replace(/^[\t ]+(?=[-*+\d>])/gm, (ws) => ws.replace(/\t/g, '  '));
    t = t.replace(/^(\d+[.)])[ \t]+/gm, '$1 ');
    t = t.replace(/^([-*+])[ \t]+/gm, '$1 ');
    return t;
  }

  async function saveNote() {
    const title = $('#edit-title').value.trim();
    const tags = $('#edit-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    let body = vditor ? vditor.getValue() : '';
    body = normalizeMarkdownForSave(body);

    let oldContent = '';
    let newRel;
    let targetDir = state.currentNoteDir || '';
    if (state.currentRel) {
      newRel = state.currentRel;
      state.prevRel = null;
      try {
        const oldResp = await api('/api/note?rel=' + encodeURIComponent(state.currentRel) + (state.currentNoteDir ? '&dir=' + encodeURIComponent(state.currentNoteDir) : ''));
        if (oldResp && oldResp.content) oldContent = oldResp.content;
      } catch {}
    } else {
      const name = (title || '未命名笔记').replace(/[\\/:*?"<>|]/g, '_');
      const { rel: dirRel, dir: noteDir } = stripDirPrefix(state.currentDir || '');
      // uniqueRel 的判重基于树节点 rel（多目录下带前缀），所以先用带前缀的 rel 判重
      const treeRel = uniqueRel(applyDirPrefix(dirRel, noteDir), name);
      const stripped = stripDirPrefix(treeRel);
      newRel = stripped.rel;
      targetDir = stripped.dir;
    }

    // 代码文件直接保存，不处理 frontmatter
    if (state.currentRel && isCodeFile(state.currentRel)) {
      const body = vditor ? vditor.getValue() : '';
      await api('/api/note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel, content: body, dir: state.currentNoteDir || '' }),
      });
      toast('已保存: ' + state.currentRel);
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      await openNote(applyDirPrefix(state.currentRel, state.currentNoteDir));
      return;
    }

    // 标题字段与正文首个一级标题同步：修改标题后保存能生效
    if (title) {
      if (/^\s*#\s+.+$/m.test(body)) {
        body = body.replace(/^(\s*)#\s+.+$/m, '$1# ' + title);
      } else {
        body = '# ' + title + '\n\n' + body.replace(/^\n+/, '');
      }
    }

    let content;
    if (tags.length) {
      content = '---\ntags: [' + tags.map((t) => '"' + t.replace(/"/g, '') + '"').join(', ') + ']\n---\n\n' + body.replace(/^\n+/, '');
    } else {
      content = body.replace(/^\n+/, '');
    }

    const saveRes = await api('/api/note', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: newRel, content, dir: targetDir }),
    });
    if (saveRes && typeof saveRes.content === 'string') {
      content = saveRes.content;
    }
    cleanupRemovedImages(oldContent, content).catch(() => {});
    const savedTreeRel = applyDirPrefix(newRel, targetDir);
    if (saveRes && saveRes.localized) {
      toast(`已保存: ${savedTreeRel}（已本地化 ${saveRes.localized} 张远程图片）`);
    } else {
      toast('已保存: ' + savedTreeRel);
    }
    await Promise.all([loadTree(), loadTags(), loadStats()]);
    await openNote(savedTreeRel);
  }

  function cancelEdit() {
    state.editing = false;
    $('#editor').classList.add('hidden');
    $('#code-editor-section').classList.add('hidden');
    if (monacoEditor) {
      monacoEditor.dispose();
      monacoEditor = null;
    }
    if (state.currentRel) {
      openNote(applyDirPrefix(state.currentRel, state.currentNoteDir));
    } else if (state.prevRel) {
      const p = state.prevRel;
      const pd = state.prevNoteDir || '';
      state.prevRel = null;
      state.prevNoteDir = '';
      openNote(applyDirPrefix(p, pd));
    } else {
      selectDir(state.currentDir || '');
    }
  }

  // ---------- new / move / delete ----------
  async function newNote() {
    state.prevRel = state.currentRel || state.prevRel; // 记住之前在看的笔记，取消时返回
    state.prevNoteDir = state.currentRel ? (state.currentNoteDir || '') : (state.prevNoteDir || '');
    state.currentRel = null;                            // 新建模式：保存时创建新文件
    state.currentNoteDir = stripDirPrefix(state.currentDir || '').dir; // 与目标目录保持一致
    state.editing = true;
    $('#search-results').classList.add('hidden');
    $('#editor').classList.remove('hidden');
    $('#viewer').classList.add('hidden');
    $('#edit-title').value = '';
    $('#edit-tags').value = '';
    ensureVditor().then(() => {
      vditor.setValue('# 新笔记\n\n');
      $('#edit-title').focus();
    }).catch((e) => {
      toast('编辑器加载失败: ' + e.message, true);
    });
  }

  // ---------- 分享 ----------
  let shareCtx = null; // { dir } 当前分享目标（云端相对路径）

  function genPassword() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = new Uint8Array(8);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return Array.from(bytes, (b) => chars[b % chars.length]).join('');
  }

  function openShareDialog(treeRel, dir) {
    shareCtx = { dir };
    $('#share-src').textContent = treeRel || '(整个云端目录)';
    $('#share-password').value = genPassword();
    $('#share-expire').value = '7';
    $('#share-result').classList.add('hidden');
    $('#btn-share-ok').disabled = false;
    $('#btn-share-ok').textContent = '创建分享';
    $('#dialog-share').classList.remove('hidden');
  }

  async function createShare() {
    if (!shareCtx) return;
    const password = $('#share-password').value.trim();
    if (password.length < 4) { toast('查看密码至少 4 位', true); return; }
    const btn = $('#btn-share-ok');
    btn.disabled = true;
    btn.textContent = '创建中…';
    try {
      const d = await api('/api/share/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dir: shareCtx.dir,
          title: ($('#share-src').textContent || '').split('/').pop(),
          password,
          expireDays: parseInt($('#share-expire').value, 10) || 0,
        }),
      });
      $('#share-link').value = d.share.url;
      $('#share-pw-show').value = password;
      $('#share-result').classList.remove('hidden');
      btn.textContent = '创建分享';
      toast('分享已创建');
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '创建分享';
      toast('创建分享失败: ' + e.message, true);
    }
  }

  function copyShareLink() {
    const link = $('#share-link').value;
    const pw = $('#share-pw-show').value;
    copyText(link + '\n查看密码: ' + pw).then(() => toast('链接和密码已复制'));
  }

  // 设置 → 分享管理列表
  // 分享统计行：总浏览、今日、最近浏览 + 每篇笔记阅读明细（可展开）
  function shareStatsHtml(s) {
    const today = new Date().toISOString().slice(0, 10);
    const views = s.views || 0;
    const todayViews = (s.viewDays || {})[today] || 0;
    const last = s.lastViewAt ? new Date(s.lastViewAt).toLocaleString() : '从未';
    const fv = Object.entries(s.fileViews || {}).sort((a, b) => b[1] - a[1]);
    const fvHtml = fv.length
      ? fv.map(([p, n]) => '<div style="display:flex;gap:8px;"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(p.split('/').pop()) + '</span><span style="flex:none;">' + n + ' 次</span></div>').join('')
      : '<div class="muted">暂无笔记阅读记录</div>';
    return (
      '<div class="share-stats muted" style="font-size:12px;padding:2px 0 8px;">' +
      '👁 总浏览 <b style="color:var(--text);">' + views + '</b> 次 · 今日 <b style="color:var(--text);">' + todayViews + '</b> 次 · 最近 ' + esc(last) +
      '<div class="share-detail hidden" style="margin-top:6px;padding:8px 10px;background:var(--bg,#f6f7f9);border-radius:6px;">' +
      '<div style="font-weight:600;margin-bottom:4px;">📝 各笔记阅读次数</div>' + fvHtml +
      '</div></div>'
    );
  }

  function shareStatusHtml(s) {
    if (s.disabled) return '<span style="flex:none;color:#d97706;">⏸ 已停用</span>';
    if (s.expired) return '<span style="flex:none;color:#d33;">已过期</span>';
    if (s.expiresAt) return '<span class="muted" style="flex:none;">至 ' + new Date(s.expiresAt).toLocaleDateString() + '</span>';
    return '<span class="muted" style="flex:none;">长期有效</span>';
  }

  async function loadCloudShares() {
    const box = $('#cloud-share-list');
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted" style="font-size:13px;">加载中…</div>';
    try {
      const d = await api('/api/cloud/shares');
      const list = d.shares || [];
      if (!list.length) { box.innerHTML = '<div class="muted" style="font-size:13px;">暂无分享。在云端目录上右键 →「🔗 分享」创建。</div>'; return; }
      box.innerHTML = list
        .map((s) => {
          const dim = s.disabled ? 'opacity:.6;' : '';
          return (
            '<div class="share-row" style="' + dim + 'display:flex;flex-direction:column;font-size:13px;padding:6px 0;border-bottom:1px solid var(--border);">' +
            '<div style="display:flex;gap:8px;align-items:center;">' +
            '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escAttr(s.paths.join(', ')) + '">' + esc(s.title || '(未命名)') + '</span>' +
            shareStatusHtml(s) +
            '<span class="muted" style="flex:none;">👁 ' + (s.views || 0) + '</span>' +
            '<button class="link-btn share-copy-link" data-url="' + escAttr(s.url) + '" style="flex:none;">复制链接</button>' +
            '<button class="link-btn share-toggle" data-id="' + escAttr(s.id) + '" data-disabled="' + (s.disabled ? '0' : '1') + '" style="flex:none;">' + (s.disabled ? '▶️ 启用' : '⏸ 停用') + '</button>' +
            '<button class="link-btn share-stats-btn" style="flex:none;">📊 统计</button>' +
            '<button class="link-btn share-del" data-id="' + escAttr(s.id) + '" style="flex:none;color:#d33;">删除</button>' +
            '</div>' +
            shareStatsHtml(s) +
            '</div>'
          );
        })
        .join('');
      box.querySelectorAll('.share-copy-link').forEach((b) =>
        b.addEventListener('click', () => copyText(b.dataset.url).then(() => toast('链接已复制（访问需查看密码）')))
      );
      // 统计展开/收起
      box.querySelectorAll('.share-stats-btn').forEach((b) =>
        b.addEventListener('click', () => {
          const detail = b.closest('.share-row').querySelector('.share-detail');
          detail.classList.toggle('hidden');
        })
      );
      // 停用 / 启用
      box.querySelectorAll('.share-toggle').forEach((b) =>
        b.addEventListener('click', async () => {
          const disabled = b.dataset.disabled === '1';
          if (disabled && !(await askConfirm('停用后该链接将立即无法访问（数据和统计保留，可随时启用）。确定停用？', '停用分享'))) return;
          try {
            await api('/api/share/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, disabled }) });
            toast(disabled ? '分享已停用' : '分享已启用');
            loadCloudShares();
          } catch (e) {
            toast(e.message, true);
          }
        })
      );
      box.querySelectorAll('.share-del').forEach((b) =>
        b.addEventListener('click', async () => {
          if (!(await askConfirm('确定删除该分享？链接与统计数据将永久删除，无法恢复。', '删除分享'))) return;
          try {
            await api('/api/share/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
            toast('分享已删除');
            loadCloudShares();
          } catch (e) {
            toast(e.message, true);
          }
        })
      );
    } catch (e) {
      box.innerHTML = '<div class="muted" style="font-size:13px;color:#d33;">' + esc(e.message) + '</div>';
    }
  }

  async function openMoveDialog() {
    if (!state.currentRel) {
      toast('请先选择一篇笔记', true);
      return;
    }
    await renderMoveDialog();
    $('#dialog-move').classList.remove('hidden');
  }

  async function renderMoveDialog(expandRel) {
    const d = await api('/api/tree');
    $('#move-src').textContent = state.currentRel;
    const box = $('#move-tree');
    box.innerHTML = renderMoveTree(d.tree, 0, expandRel || '');
    if (!expandRel) window._moveTarget = '';
    bindMoveTree(box);
    if (expandRel) {
      box.querySelectorAll('.tree-node.dir.active').forEach((n) => n.classList.remove('active'));
      const node = box.querySelector('.tree-node[data-rel="' + escAttr(expandRel) + '"]');
      if (node) {
        node.classList.add('active');
        window._moveTarget = expandRel;
      }
    }
  }

  function renderMoveTree(node, depth = 0, targetRel = '') {
    if (!node) return '';
    const inPath = (rel) => !!targetRel && (targetRel === rel || targetRel.startsWith(rel + '/'));
    let html = '';
    const children = node.children || [];
    if (node.type === 'dir') {
      const open = depth < 2 || inPath(node.relPath);
      html +=
        '<div class="tree-node dir" data-rel="' + esc(node.relPath) + '" data-type="dir">' +
        '<span class="arrow">' + (children.length ? (open ? '▾' : '▸') : '') + '</span>' +
        '<span class="icon">📁</span><span>' + esc(node.name) + '</span>' +
        '</div>';
      html +=
        '<div class="tree-children' + (open ? '' : ' collapsed') + '" data-parent="' + esc(node.relPath) + '">' +
        children.map((c) => renderMoveTree(c, depth + 1, targetRel)).join('') +
        '</div>';
    } else if (node.type === 'file' && children.length) {
      // 该笔记拥有同名子目录（子笔记目录），作为可移动目标展示
      const subRel = String(node.relPath).replace(/\.[mM][dD]$/, '');
      const open = depth < 2 || inPath(subRel);
      html +=
        '<div class="tree-node dir" data-rel="' + esc(subRel) + '" data-type="dir">' +
        '<span class="arrow">' + (open ? '▾' : '▸') + '</span>' +
        '<span class="icon">📁</span><span>' + esc(subRel) + '</span>' +
        '</div>';
      html +=
        '<div class="tree-children' + (open ? '' : ' collapsed') + '" data-parent="' + esc(subRel) + '">' +
        children.map((c) => renderMoveTree(c, depth + 1, targetRel)).join('') +
        '</div>';
    }
    return html;
  }

  async function newMoveSubfolder() {
    const parent = window._moveTarget || state.currentDir || '';
    const name = await askInput('输入新分类名称：', '新分类');
    if (!name) return;
    const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    if (!clean) return;
    const { rel: parentRel, dir } = stripDirPrefix(parent);
    const rel = parentRel ? parentRel + '/' + clean : clean;
    const treeRel = applyDirPrefix(rel, dir);
    await api('/api/folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel, dir }),
    });
    toast('已创建分类: ' + treeRel);
    await renderMoveDialog(treeRel);
    await loadTree();
  }

  function bindMoveTree(container, tree) {
    // renderMoveDialog 每次打开都会重绘 innerHTML，但容器 #move-tree 是同一个；
    // 必须只绑定一次，否则第二次打开后同一点击会触发多次 toggle，展开/收起互相抵消
    if (container._moveWired) return;
    container._moveWired = true;
    container.addEventListener('click', (e) => {
      const node = e.target.closest('.tree-node');
      if (!node || node.dataset.type !== 'dir') return;
      const arrow = node.querySelector('.arrow');
      const childrenBox = document.querySelector('#move-tree .tree-children[data-parent="' + escAttr(node.dataset.rel) + '"]');
      if (childrenBox) {
        childrenBox.classList.toggle('collapsed');
        arrow.textContent = childrenBox.classList.contains('collapsed') ? '▸' : '▾';
      }
      container.querySelectorAll('.tree-node.dir.active').forEach((n) => n.classList.remove('active'));
      node.classList.add('active');
      window._moveTarget = node.dataset.rel;
    });
  }

  async function confirmMove() {
    if (!state.currentRel) return;
    const target = window._moveTarget || '';
    const fromDir = state.currentNoteDir || '';
    const t = stripDirPrefix(target);
    if ((t.dir || '') !== fromDir) {
      toast('暂不支持跨笔记目录移动', true);
      return;
    }
    const name = state.currentRel.split('/').pop();
    const to = t.rel ? t.rel + '/' + name : name;
    if (to === state.currentRel) {
      toast('位置未变化');
      $('#dialog-move').classList.add('hidden');
      return;
    }
    const from = state.currentRel;
    const treeTo = applyDirPrefix(to, fromDir);
    const bt = busyToast('正在移动：' + from + ' → ' + treeTo + ' …');
    try {
      await api('/api/note/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to, dir: fromDir }),
      });
      bt.finish('已移动 → ' + treeTo);
      $('#dialog-move').classList.add('hidden');
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      await openNote(treeTo);
    } catch (e) {
      bt.finish('移动失败: ' + e.message, true);
    }
  }

  async function deleteNote() {
    if (!state.currentRel) return;
    if (!(await askConfirm('确定删除该笔记？\n' + state.currentRel, '删除笔记'))) return;
    await api('/api/note/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: state.currentRel, dir: state.currentNoteDir || '' }),
    });
    toast('已删除');
    state.currentRel = null;
    await Promise.all([loadTree(), loadTags(), loadStats()]);
    selectDir(state.currentDir || '');
  }

  // ---------- search ----------
  async function runSearch(q) {
    const d = await api('/api/search?q=' + encodeURIComponent(q));
    $('#viewer').classList.add('hidden');
    $('#editor').classList.add('hidden');
    $('#search-results').classList.remove('hidden');
    $('#results-title').textContent = '“' + q + '” 共 ' + d.total + ' 条结果';
    const terms = d.query.trim().split(/\s+/).filter(Boolean);
    $('#results-list').innerHTML = d.results.length
      ? d.results
          .map((r) => {
            const pathHtml = highlight(r.relPath, terms);
            const title = r.title || r.relPath;
            const t = terms.length ? highlight(title, terms) : esc(title);
            const snippet = r.snippet ? highlight(r.snippet, terms) : '';
            return (
              '<div class="result-item" data-rel="' + esc(r.relPath) + '">' +
              '<h4>' + t + '</h4>' +
              '<div class="path">' + pathHtml + '</div>' +
              (snippet ? '<div class="snippet">' + snippet + '</div>' : '') +
              '<div class="meta">' +
              (r.tags.length ? '🏷 ' + r.tags.map(esc).join(', ') + ' · ' : '') +
              '相关度 <span class="hl-score">' + r.score + '</span>' +
              '</div>' +
              '</div>'
            );
          })
          .join('')
      : '<p class="empty">没有匹配的笔记，换几个关键词试试。</p>';
    document.querySelectorAll('.result-item').forEach((el) =>
      el.addEventListener('click', () => {
        state.currentRel = el.dataset.rel;
        openNote(el.dataset.rel);
      })
    );
  }

  function clearSearch() {
    state.searchMode = false;
    $('#search-results').classList.add('hidden');
  }

  // ---------- AI ----------
  function aiLoading(boxId, msg) {
    const box = $(boxId);
    box.className = 'ai-out';
    box.innerHTML = '<div class="loading">⏳ ' + esc(msg) + '...</div>';
    return box;
  }

  function aiError(box, err) {
    box.className = 'ai-out error';
    box.innerHTML = '⚠️ ' + esc(err.message || String(err));
  }

  let _classify = null; // 最近一次智能归类结果

  function classifyListValue(line) {
    const m = line.match(/:\s*\[?([^\]]*?)\]?\s*$/);
    return m ? m[1].split(/[,\s]+/).filter(Boolean) : [];
  }

  function mergeListLine(line, add) {
    const bracket = /\[[^\]]*\]/.test(line);
    const merged = [...new Set([...classifyListValue(line), ...add])];
    return (bracket ? '[' + merged.join(', ') + ']' : merged.join(', '));
  }

  function insertSummaryAfterTitle(body, summary) {
    const stripped = body.replace(/^(?:[ \t]*\r?\n)+/, '');
    const m = stripped.match(/^(#{1,6}\s+[^\n]*)(?=\r?\n|$)/);
    if (!m) return '> **摘要：** ' + summary + '\n\n' + body;
    const rest = stripped.slice(m[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
    return m[0] + '\n\n> **摘要：** ' + summary + '\n\n' + rest;
  }

  async function applyClassify() {
    const d = _classify;
    const box = $('#ai-classify-out');
    if (!state.currentRel || !d) return;
    if (d.relPath && d.relPath !== state.currentRel) {
      toast('当前笔记已变化，请重新分析', true);
      box.className = 'ai-out error';
      box.innerHTML = '⚠️ 当前笔记已变化，请点击"分析当前笔记"重新分析后再应用。';
      return;
    }
    const btn = $('#btn-apply-classify');
    if (btn) btn.disabled = true;
    try {
      const tags = (d.tags || []).map((s) => String(s).trim()).filter(Boolean);
      const keywords = (d.keywords || []).map((s) => String(s).trim()).filter(Boolean);
      const summary = String(d.summary || '').trim();
      const note = await api(noteApiUrl('/api/note'));
      let content = note.content;
      let fm = null;
      let body = content;
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
      if (fmMatch) {
        fm = fmMatch[1];
        body = content.slice(fmMatch[0].length);
      }
      if (fm) {
        const lines = fm.split(/\r?\n/);
        const tagIdx = lines.findIndex((l) => /^tags\s*:/.test(l));
        if (tagIdx >= 0) lines[tagIdx] = 'tags: ' + mergeListLine(lines[tagIdx], tags);
        else if (tags.length) lines.push('tags: [' + tags.join(', ') + ']');
        const kwIdx = lines.findIndex((l) => /^keywords\s*:/.test(l));
        if (kwIdx >= 0) lines[kwIdx] = 'keywords: ' + mergeListLine(lines[kwIdx], keywords);
        else if (keywords.length) lines.push('keywords: [' + keywords.join(', ') + ']');
        fm = lines.join('\n');
      } else {
        const lines = [];
        if (tags.length) lines.push('tags: [' + tags.join(', ') + ']');
        if (keywords.length) lines.push('keywords: [' + keywords.join(', ') + ']');
        fm = lines.join('\n') || null;
      }
      if (summary) body = insertSummaryAfterTitle(body, summary);
      const newContent = fm ? '---\n' + fm + '\n---\n\n' + body : body;
      await api('/api/note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel, content: newContent, dir: state.currentNoteDir || '' }),
      });
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      await openCurrentNote();
      box.className = 'ai-out done';
      box.innerHTML = '✅ 已应用智能归类结果（摘要 / 标签 / 关键词）。';
      toast('已应用智能归类结果');
    } catch (e) {
      aiError(box, e);
    }
  }

  async function aiClassify() {
    if (!state.currentRel) return toast('请先选择一篇笔记', true);
    const box = aiLoading('#ai-classify-out', 'AI 正在分析归类');
    try {
      const d = await api('/api/classify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel }),
      });
      _classify = d;
      box.className = 'ai-out done';
      box.innerHTML =
        '<b>建议分类：</b>' + esc(d.category || '—') + '<br>' +
        '<b>建议标签：</b>' + (d.tags?.length ? d.tags.map(esc).join(', ') : '—') + '<br>' +
        '<b>摘要：</b>' + esc(d.summary || '—') + '<br>' +
        '<b>关键词：</b>' + (d.keywords?.length ? d.keywords.map(esc).join(', ') : '—') +
        '<button id="btn-apply-classify" class="ai-btn">✅ 应用分析结果</button>';
      const btn = $('#btn-apply-classify');
      if (btn) btn.addEventListener('click', applyClassify);
    } catch (e) {
      aiError(box, e);
    }
  }

  // v1.2: 批量归类分析
  async function aiBatchClassify() {
    const box = aiLoading('#ai-batch-out', 'AI 正在分析全库笔记（可能需要几分钟）');
    try {
      const d = await api('/api/batch-classify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      box.className = 'ai-out done';
      let html = `<b>分析完成：</b>共 ${d.count} 篇笔记<br><br>`;
      html += '<table style="width:100%;border-collapse:collapse;font-size:12px;">';
      html += '<tr style="background:var(--code-bg);"><th style="padding:4px;text-align:left;border:1px solid var(--border);">原路径</th><th style="padding:4px;text-align:left;border:1px solid var(--border);">建议分类</th><th style="padding:4px;text-align:left;border:1px solid var(--border);">理由</th></tr>';
      for (const r of d.results || []) {
        html += `<tr><td style="padding:4px;border:1px solid var(--border);word-break:break-all;">${esc(r.relPath || '')}</td><td style="padding:4px;border:1px solid var(--border);">${esc(r.suggestedCategory || '')}</td><td style="padding:4px;border:1px solid var(--border);">${esc(r.reason || '')}</td></tr>`;
      }
      html += '</table>';
      html += `<br><button id="btn-download-report" class="ai-btn">📥 下载 Markdown 报告</button>`;
      box.innerHTML = html;
      const dlBtn = box.querySelector('#btn-download-report');
      if (dlBtn) {
        dlBtn.addEventListener('click', () => {
          const blob = new Blob([d.report || ''], { type: 'text/markdown' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = '批量归类报告.md';
          a.click();
        });
      }
    } catch (e) {
      aiError(box, e);
    }
  }

  // v1.4: 复习计划
  async function loadReviewPlan() {
    const box = aiLoading('#ai-review-plan', '加载复习计划');
    try {
      const d = await api('/api/review/due');
      box.className = 'ai-out done';
      const s = d.stats;
      let html = `<div style="margin-bottom:8px;">`;
      html += `<b>总计 ${s.total} 篇</b> · `;
      html += `<span style="color:var(--accent)">待复习 ${s.dueCount}</span> · `;
      html += `新笔记 ${s.newCount} · `;
      html += `已复习 ${s.reviewedCount} · `;
      html += `已掌握 ${s.masteredCount}`;
      html += `</div>`;
      if (!d.items?.length) {
        html += '<p style="color:var(--muted)">今日无需复习，干得好！</p>';
      } else {
        html += `<div id="review-list-toggle" style="cursor:pointer;color:var(--accent);font-size:13px;margin-bottom:4px;">▼ 展开复习列表（${d.items.length} 篇）</div>`;
        html += '<ul id="review-list" style="margin:4px 0;padding-left:18px;display:none;">';
        for (const item of d.items) {
          const label = item.isNew ? '📖 新' : '🔄 待复习';
          html += `<li><a href="#" class="review-link" data-rel="${esc(item.relPath)}" style="color:var(--accent);text-decoration:none;">${esc(item.title)}</a> <span style="color:var(--muted);font-size:12px;">${label}</span></li>`;
        }
        html += '</ul>';
        html += '<div style="margin-top:8px;font-size:12px;color:var(--muted);">打开笔记后，右下角出现评分面板，打分后自动标记复习完成。</div>';
      }
      box.innerHTML = html;
      // 折叠/展开
      const toggle = box.querySelector('#review-list-toggle');
      const list = box.querySelector('#review-list');
      if (toggle && list) {
        toggle.addEventListener('click', () => {
          const open = list.style.display !== 'none';
          list.style.display = open ? 'none' : '';
          toggle.textContent = open ? `▶ 展开复习列表（${d.items.length} 篇）` : `▼ 收起复习列表`;
        });
      }
      box.querySelectorAll('.review-link').forEach((a) => {
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          const rel = a.dataset.rel;
          if (rel) {
            state.reviewMode = true;
            openNote(rel);
          }
        });
      });
    } catch (e) {
      aiError(box, e);
    }
  }

  async function aiExpand(mode) {
    if (!state.currentRel) return toast('请先选择一篇笔记', true);
    const prompt = $('#ai-expand-prompt').value.trim();
    const box = aiLoading('#ai-expand-out', 'AI 正在扩展知识（可耗时较久）');
    try {
      const d = await api('/api/expand', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel, prompt }),
      });
      const text = d.markdown.replace(/^```(?:markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
      if (mode === 'append') {
        const note = await api(noteApiUrl('/api/note'));
        const newContent = note.content.endsWith('\n') ? note.content + '\n' + text : note.content + '\n\n' + text;
        await api('/api/note', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel: state.currentRel, content: newContent, dir: state.currentNoteDir || '' }),
        });
        box.className = 'ai-out done';
        box.innerHTML = '✅ 已追加到当前笔记';
        toast('已追加到当前笔记');
        await openCurrentNote();
      } else {
        const base = state.currentRel.replace(/\.md$/i, '');
        const newRel = base + '·扩展.md';
        await api('/api/note', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel: newRel, content: text, dir: state.currentNoteDir || '' }),
        });
        box.className = 'ai-out done';
        box.innerHTML = '✅ 已生成新笔记：' + esc(applyDirPrefix(newRel, state.currentNoteDir || ''));
        await Promise.all([loadTree(), loadStats()]);
      }
    } catch (e) {
      aiError(box, e);
    }
  }

  async function createAiNote(rel, content) {
    await loadTree();
    const noteDir = state.currentNoteDir || '';
    let target = rel;
    let n = 2;
    const dir = relDir(rel);
    const stem = rel.split('/').pop().replace(/\.md$/i, '');
    // relExists 基于树节点 rel（多目录下带前缀），判重时需补回前缀
    while (relExists(applyDirPrefix(target, noteDir))) {
      target = (dir ? dir + '/' : '') + stem + '(' + n + ').md';
      n++;
    }
    await api('/api/note', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: target, content, dir: noteDir }),
    });
    await Promise.all([loadTree(), loadStats()]);
    return applyDirPrefix(target, noteDir);
  }

  async function aiSummary() {
    if (!state.currentRel) return toast('请先选择一篇笔记', true);
    const box = aiLoading('#ai-review-out', 'AI 正在生成复习摘要');
    try {
      const d = await api('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: state.currentRel }),
      });
      const text = d.markdown.replace(/^```(?:markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
      const newRel = await createAiNote(state.currentRel.replace(/\.md$/i, '') + '·复习摘要.md', text);
      box.className = 'ai-out done';
      box.innerHTML = '✅ 复习摘要已生成：' + esc(newRel);
      toast('复习摘要已生成：' + newRel);
    } catch (e) {
      aiError(box, e);
    }
  }

  async function aiQuiz() {
    if (!state.currentRel) return toast('请先选择一篇笔记', true);
    const box = aiLoading('#ai-review-out', 'AI 正在生成自测题');
    try {
      const d = await api('/api/quiz', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rels: state.selectedRels.length ? state.selectedRels : [state.currentRel], count: 5 }),
      });
      const text = d.markdown.replace(/^```(?:markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
      const newRel = await createAiNote(state.currentRel.replace(/\.md$/i, '') + '·自测题.md', text);
      box.className = 'ai-out done';
      box.innerHTML = '✅ 自测题已生成：' + esc(newRel);
      toast('自测题已生成：' + newRel);
    } catch (e) {
      aiError(box, e);
    }
  }

  let _chatBusy = false; // 对话窗口请求进行中

  function openAiChat() {
    const ctx = state.currentRel || (state.selectedRels.length ? dirName(state.selectedRels[0]) + ' 等 ' + state.selectedRels.length + ' 篇' : '');
    $('#ai-chat-ctx').textContent = ctx ? '参考：' + ctx : '';
    const dlg = $('#dialog-ai-chat');
    dlg.classList.remove('hidden');
    const q = $('#ai-ask-question').value.trim();
    if (q) {
      $('#ai-ask-question').value = '';
      $('#ai-chat-input').value = q;
      sendAiChat();
    } else {
      const input = $('#ai-chat-input');
      input.focus();
      const body = $('#ai-chat-body');
      if (!body.querySelector('.chat-msg')) {
        body.innerHTML = '<div class="chat-empty">输入问题开始与 AI 对话</div>';
      }
    }
  }

  function closeAiChat() {
    $('#dialog-ai-chat').classList.add('hidden');
  }

  function appendAiMsg(type, content, md) {
    const body = $('#ai-chat-body');
    const empty = body.querySelector('.chat-empty');
    if (empty) empty.remove();
    const row = document.createElement('div');
    row.className = 'chat-msg ' + type;
    if (type === 'user') {
      const bubble = document.createElement('div');
      bubble.className = 'chat-bubble';
      bubble.textContent = content;
      row.appendChild(bubble);
    } else if (content === 'thinking') {
      row.innerHTML = '<div class="chat-bubble"><div class="chat-tip">⏳ AI 检索并思考中...</div></div>';
    } else if (content === 'error') {
      row.innerHTML = '<div class="chat-bubble"><div class="chat-error">⚠️ ' + esc(md) + '</div></div>';
    } else {
      row.innerHTML =
        '<div class="chat-bubble markdown-body">' + renderMarkdown(content) + '</div>' +
        '<div class="chat-actions">' +
        '<button class="chat-act" data-act="copy">📋 复制</button>' +
        '<button class="chat-act" data-act="insert">📥 插入到当前笔记</button>' +
        '<button class="chat-act" data-act="new">📄 生成新笔记</button>' +
        '</div>';
      row.querySelectorAll('.chat-act').forEach((b) =>
        b.addEventListener('click', () => chatAnswerAction(b.dataset.act, md))
      );
    }
    body.appendChild(row);
    body.scrollTop = body.scrollHeight;
    return row;
  }

  function copyText(txt) {
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) { /* ignore */ }
      document.body.removeChild(ta);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(txt).catch(fallback);
    }
    return Promise.resolve(fallback());
  }

  async function chatAnswerAction(act, md) {
    if (act === 'copy') {
      await copyText(md);
      toast('已复制回答');
      return;
    }
    if (!state.currentRel) return toast('请先在左侧选择一篇笔记', true);
    try {
      if (act === 'insert') {
        const note = await api(noteApiUrl('/api/note'));
        const newContent = note.content.endsWith('\n') ? note.content + '\n' + md : note.content + '\n\n' + md;
        await api('/api/note', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel: state.currentRel, content: newContent, dir: state.currentNoteDir || '' }),
        });
        await Promise.all([loadTree(), loadTags(), loadStats()]);
        await openCurrentNote();
        toast('已插入到当前笔记');
      } else if (act === 'new') {
        const newRel = await createAiNote(state.currentRel.replace(/\.md$/i, '') + '·问答.md', md);
        toast('已生成新笔记：' + newRel);
      }
    } catch (e) {
      toast(act === 'insert' ? '插入失败: ' + e.message : '生成失败: ' + e.message, true);
    }
  }

  async function sendAiChat() {
    if (_chatBusy) return;
    const input = $('#ai-chat-input');
    const q = input.value.trim();
    if (!q) return;
    if (!state.selectedRels.length) {
      input.value = '';
      toast('请先选择笔记或分类', true);
      return;
    }
    input.value = '';
    appendAiMsg('user', q);
    appendAiMsg('ai', 'thinking');
    _chatBusy = true;
    $('#btn-ai-chat-send').disabled = true;
    try {
      const d = await api('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rels: state.selectedRels, question: q }),
      });
      const md = d.answer.replace(/^```(?:markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
      const thinking = $('#ai-chat-body').querySelector('.chat-msg:last-child');
      if (thinking) thinking.remove();
      appendAiMsg('ai', md, md);
    } catch (e) {
      const thinking = $('#ai-chat-body').querySelector('.chat-msg:last-child');
      if (thinking) thinking.remove();
      appendAiMsg('ai', 'error', e.message || String(e));
    } finally {
      _chatBusy = false;
      $('#btn-ai-chat-send').disabled = false;
      $('#ai-chat-input').focus();
    }
  }

  // ---------- settings ----------
  const providerDefaults = {
    deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
    openai: { baseUrl: 'https://api.openai.com', model: 'gpt-4o' },
    claude: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
    moonshot: { baseUrl: 'https://api.moonshot.cn', model: 'moonshot-v1-8k' },
    zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    ollama: { baseUrl: 'http://localhost:11434', model: 'llama3' },
    custom: { baseUrl: '', model: '' },
  };

  function getSelectedModel() {
    const select = $('#cfg-model-select');
    const input = $('#cfg-model-input');
    const val = select.value;
    if (val === '__custom__') return input.value.trim();
    return val;
  }

  async function loadModelList(provider, baseUrl, apiKey, currentModel) {
    const select = $('#cfg-model-select');
    const input = $('#cfg-model-input');
    const isOllama = provider === 'ollama';
    const noKeyNeeded = isOllama || provider === 'custom';
    $('#cfg-apikey-label').style.display = noKeyNeeded ? 'none' : '';
    if (isOllama && !baseUrl) $('#cfg-baseurl').value = 'http://localhost:11434';
    select.innerHTML = '<option value="">加载中...</option>';
    input.style.display = 'none';
    input.value = '';
    try {
      const params = new URLSearchParams({ provider, baseUrl: baseUrl || '', apiKey: apiKey || '' });
      const d = await api('/api/ai/models?' + params.toString());
      select.innerHTML = '';
      if (d.models && d.models.length) {
        for (const m of d.models) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.name;
          select.appendChild(opt);
        }
        // 添加自定义选项
        const customOpt = document.createElement('option');
        customOpt.value = '__custom__';
        customOpt.textContent = '✏️ 手动输入模型名称...';
        select.appendChild(customOpt);
        input.style.display = 'none';
      } else {
        // 无模型列表，直接显示文本输入
        select.innerHTML = '<option value="__custom__">✏️ 手动输入模型名称</option>';
        input.style.display = '';
      }
      if (currentModel) {
        const exists = Array.from(select.options).some((o) => o.value === currentModel);
        if (exists) {
          select.value = currentModel;
        } else {
          select.value = '__custom__';
          input.value = currentModel;
          input.style.display = '';
        }
      }
    } catch {
      select.innerHTML = '<option value="__custom__">✏️ 手动输入模型名称</option>';
      input.style.display = '';
      if (currentModel) input.value = currentModel;
    }
  }

  function openSettings() {
    $('#cfg-version').textContent = 'v' + (state.config?.version || updateInfo?.current || '—');
    const cloudDir = state.config?.cloud?.dir || '';
    const dirs = (state.config.notesDirs || (state.config.notesDir ? [state.config.notesDir] : []))
      // 云端目录由「云端同步」自动管理，不在笔记目录列表中展示
      .filter((d) => !cloudDir || d !== cloudDir);
    $('#cfg-notesdirs').value = dirs.join('\n');
    const reviewDirs = state.config.reviewDirs || [];
    $('#cfg-reviewdirs').value = reviewDirs.join('\n');
    const ignoreDirs = (state.config.index?.ignoreDirs || []).filter((d) => d !== '_attachments' && d !== '.cognote-sync');
    $('#cfg-ignore-dirs').value = ignoreDirs.join(', ');
    $('#cfg-multi-dir-index').checked = !!state.config.multiDirIndex;
    const localizeImages = $('#cfg-localize-remote-images');
    if (localizeImages) localizeImages.checked = !!(state.config.attachments && state.config.attachments.localizeRemoteImages);
    // 云端同步
    const cloud = state.config.cloud || {};
    $('#cfg-cloud-enabled').checked = !!cloud.enabled;
    $('#cfg-cloud-url').value = cloud.url || '';
    $('#cfg-cloud-token').value = '';
    $('#cfg-cloud-token').placeholder = cloud.tokenSet ? '已保存（留空表示不修改）' : '输入云端访问 Token';
    $('#cfg-cloud-dir').value = cloud.dir || '';
    $('#cfg-cloud-interval').value = cloud.intervalSec || 60;
    $('#cfg-cloud-encrypt').checked = !!cloud.encrypt;
    const localEnc = $('#cfg-cloud-local-encrypt');
    if (localEnc) localEnc.checked = !!cloud.localEncrypt;
    $('#cfg-cloud-passphrase').value = '';
    $('#cfg-cloud-passphrase').placeholder = cloud.passphraseSet ? '已保存（留空表示不修改）' : '输入加密口令';
    renderCloudSettingsStatus(state.cloudStatus || cloud);

    // 访问口令 / 锁定
    const auth = state.config.auth || {};
    const authEnabledEl = $('#cfg-auth-enabled');
    if (authEnabledEl) authEnabledEl.checked = !!auth.enabled;
    const authPwd = $('#cfg-auth-password');
    if (authPwd) {
      authPwd.value = '';
      authPwd.placeholder = auth.passwordSet ? '已保存（留空表示不修改）' : '设置访问口令';
    }
    const provider = state.config.ai?.provider || 'deepseek';
    $('#cfg-ai-provider').value = provider;
    $('#cfg-apikey').value = '';
    const baseurl = state.config.ai?.baseUrl || '';
    $('#cfg-baseurl').value = baseurl;
    const model = state.config.ai?.model || state.config.deepseek?.model || '';
    $('#dialog-settings').classList.remove('hidden');
    loadModelList(provider, baseurl, '', model);
    refreshCloudStatus(true);
  }

  async function saveSettings() {
    const dirsText = $('#cfg-notesdirs').value.trim();
    const notesDirs = dirsText.split(/\n/).map((s) => s.trim()).filter(Boolean);
    if (!notesDirs.length && !state.config?.cloud?.enabled) return toast('请至少填写一个笔记目录', true);
    const reviewDirsText = $('#cfg-reviewdirs').value.trim();
    const reviewDirs = reviewDirsText.split(/\n/).map((s) => s.trim()).filter(Boolean);
    const ignoreDirs = $('#cfg-ignore-dirs').value
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!ignoreDirs.includes('_attachments')) ignoreDirs.push('_attachments');
    if (!ignoreDirs.includes('.cognote-sync')) ignoreDirs.push('.cognote-sync');
    const provider = $('#cfg-ai-provider').value;
    const apiKey = $('#cfg-apikey').value.trim();
    const baseUrl = $('#cfg-baseurl').value.trim();
    const model = getSelectedModel();
    const defaults = providerDefaults[provider] || providerDefaults.deepseek;
    const aiConfig = {
      provider,
      apiKey: apiKey || undefined,
      baseUrl: baseUrl || defaults.baseUrl,
      model: model || defaults.model,
    };
    // 访问口令 / 锁定（必须先解析，再组装 body）
    const authEnabled = !!$('#cfg-auth-enabled')?.checked;
    const authPassword = $('#cfg-auth-password')?.value || '';
    if (authEnabled && !authPassword.trim() && !state.config?.auth?.passwordSet) {
      return toast('启用访问口令前请先设置口令', true);
    }

    const body = {
      notesDirs,
      reviewDirs,
      multiDirIndex: $('#cfg-multi-dir-index').checked,
      index: { ignoreDirs },
      attachments: { localizeRemoteImages: !!$('#cfg-localize-remote-images')?.checked },
      ai: aiConfig,
      auth: { enabled: authEnabled, password: authPassword },
    };
    if (!aiConfig.apiKey) delete body.ai.apiKey;
    if (!authPassword.trim()) delete body.auth.password;

    // 云端同步配置（地址 / Token / 目录 / 开关）—— 先本地校验，避免保存一半才报错
    const cloudEnabled = $('#cfg-cloud-enabled').checked;
    const cloudUrl = $('#cfg-cloud-url').value.trim();
    const cloudToken = $('#cfg-cloud-token').value.trim();
    const cloudDir = $('#cfg-cloud-dir').value.trim();
    const cloudInterval = Number($('#cfg-cloud-interval').value) || 60;
    const cloudEncrypt = $('#cfg-cloud-encrypt').checked;
    const cloudLocalEncrypt = !!$('#cfg-cloud-local-encrypt')?.checked;
    const cloudPassphrase = $('#cfg-cloud-passphrase').value;
    if (cloudEnabled && !cloudUrl) {
      return toast('启用云端同步前请填写服务器地址', true);
    }
    if (cloudEnabled && !cloudToken && !state.config?.cloud?.tokenSet) {
      return toast('启用云端同步前请填写 Token', true);
    }
    if (cloudEncrypt && !cloudPassphrase.trim() && !state.config?.cloud?.passphraseSet) {
      return toast('开启云端加密前请设置加密口令', true);
    }
    if (cloudLocalEncrypt && !cloudPassphrase.trim() && !state.config?.cloud?.passphraseSet) {
      return toast('开启本地加密存储前请设置加密口令（与云端加密共用）', true);
    }
    // 开启加密且已有分享 → 明确提醒（旧分享内容为创建时的明文快照，需重建才纳入加密）
    if (cloudEncrypt && !state.config?.cloud?.encrypt) {
      try {
        const d = await api('/api/cloud/shares');
        if ((d.shares || []).length) {
          const okGo = window.confirm('开启云端加密后，已有的分享仍是创建时的明文快照（内容不会自动加密）。\n\n建议删除旧分享并重新创建。确定要开启吗？');
          if (!okGo) return;
        }
      } catch { /* 分享列表获取失败不阻塞保存 */ }
    }

    // 保存过程给出「进行中 → 成功 / 失败」三态提示（重建索引可能耗时）
    const btn = $('#btn-settings-ok');
    if (btn) btn.disabled = true;
    const bt = busyToast('正在保存设置并重建索引…');
    try {
      await api('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (cloudEnabled || state.config?.cloud?.enabled) {
        const r = await api('/api/cloud/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: cloudEnabled,
            url: cloudUrl,
            token: cloudToken,
            dir: cloudDir,
            intervalSec: cloudInterval,
            encrypt: cloudEncrypt,
            localEncrypt: cloudLocalEncrypt,
            passphrase: cloudPassphrase, // 留空 = 不修改已保存的口令
          }),
        });
        if (r && typeof r.migrated === 'number' && r.migrated > 0) {
          toast(`本地云同步目录已转换 ${r.migrated} 个文件的加密状态`);
        }
      }
    } catch (e) {
      bt.finish('❌ 设置保存失败：' + e.message, true);
      return; // 保持对话框打开，修正后可直接重试
    } finally {
      if (btn) btn.disabled = false;
    }

    bt.finish('✅ 设置已保存，索引已重建');
    $('#dialog-settings').classList.add('hidden');
    try {
      await fetchConfig();
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      refreshCloudStatus(true);
      if (state.config?.cloud?.enabled) cloudSyncNow(false);
    } catch {
      /* 保存结果已提示，后续刷新失败不打断 */
    }
  }

  // ---------- 自动更新 ----------
  let updateInfo = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 启动时/手动检查更新（更新源不可达时静默，不打扰使用）
  async function checkUpdate(silent = true) {
    try {
      const d = await api('/api/update/check');
      updateInfo = d;
      const btn = $('#btn-update');
      if (btn) {
        if (d.updateAvailable) { btn.textContent = '⬆ v' + d.latest; btn.classList.remove('hidden'); }
        else btn.classList.add('hidden');
      }
      const hint = $('#upd-hint');
      if (hint) {
        hint.textContent = d.updateAvailable ? `发现新版本 v${d.latest}`
          : d.error ? '检查失败：' + d.error
          : d.source === 'git' ? '源码安装（git），请 git pull 更新'
          : d.source === 'pkg' ? '单文件打包模式，请到官网下载新版'
          : '已是最新版本 ✓';
      }
      return d;
    } catch (e) {
      if (!silent) toast('检查更新失败: ' + e.message, true);
      return null;
    }
  }

  function openUpdateDialog() {
    const d = updateInfo;
    if (!d) { toast('尚未完成更新检查，请稍候再试', true); return; }
    $('#upd-current').textContent = '当前版本：v' + d.current;
    const apply = $('#btn-update-apply');
    if (d.updateAvailable) {
      $('#upd-latest').textContent = `发现新版本：v${d.latest}`;
      $('#upd-latest').style.color = 'var(--accent)';
      $('#upd-notes').textContent = d.notes || '（更新说明见官网 https://cognote.flacn.net）';
      apply.disabled = false;
      apply.classList.remove('hidden');
    } else {
      $('#upd-latest').textContent = d.error ? '检查更新失败：' + d.error
        : d.source === 'git' ? '源码安装（git clone），请在仓库目录执行 git pull 更新'
        : d.source === 'pkg' ? '单文件打包模式，请到官网下载新版覆盖安装'
        : '已是最新版本 ✓';
      $('#upd-latest').style.color = '';
      $('#upd-notes').textContent = '';
      apply.classList.add('hidden');
    }
    $('#dialog-update').classList.remove('hidden');
  }

  // 一键更新：下载校验 → 重启服务 → 自动刷新页面
  async function applyUpdate() {
    const d = updateInfo;
    if (!d || !d.updateAvailable) return;
    const go = await askConfirm(
      `确认更新到 v${d.latest}？\n\n` +
      '· 下载应用更新包并校验 SHA256（几百 KB）\n' +
      '· 服务自动重启，页面随后自动刷新（约 10~40 秒）\n' +
      '· 笔记 / 配置 / 索引数据不受影响；更新失败会自动回滚',
      '应用更新'
    );
    if (!go) return;
    $('#btn-update-apply').disabled = true;
    const bt = busyToast('正在下载并校验更新包…');
    try {
      const r = await api('/api/update/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      bt.finish('🔄 ' + (r.message || '正在重启服务…'));
    } catch (e) {
      bt.finish('更新失败: ' + e.message, true);
      $('#btn-update-apply').disabled = false;
      return;
    }
    // 轮询更新结果（服务重启期间请求失败属正常）
    for (let i = 0; i < 150; i++) {
      await sleep(800);
      let j = null;
      try {
        const res = await fetch('/api/update/result?ts=' + Date.now(), { cache: 'no-store' });
        if (res.ok) j = await res.json();
      } catch { /* 重启中 */ }
      const r = j && j.result;
      if (r && r.to === d.latest) {
        if (r.ok) {
          bt.finish(`✅ 已更新到 v${d.latest}，页面即将刷新…`);
          setTimeout(() => location.reload(), 1500);
        } else {
          bt.finish('更新失败：' + (r.error || '未知错误') + (r.restarted ? '（已回滚并重启）' : ''), true);
          $('#btn-update-apply').disabled = false;
        }
        return;
      }
    }
    bt.finish('更新超时：服务未恢复，请手动重启 Cognote（更新结果见目录内 update.log）', true);
    $('#btn-update-apply').disabled = false;
  }

  // 读取失败时的友好提示（悬空链接/已移动文件不再抛原始 ENOENT）
  function noteReadError(e) {
    const msg = String((e && e.message) || e || '');
    return /ENOENT|文件不存在|no such file|not found/i.test(msg)
      ? '笔记不存在（可能已被移动或删除）'
      : '读取失败：' + msg;
  }

  // v1.3: 双链图
  async function openLinkGraph() {
    const container = $('#link-graph-container');
    container.innerHTML = '<p style="color:var(--muted)">加载中...</p>';
    $('#dialog-links').classList.remove('hidden');
    try {
      const data = await api('/api/links');
      if (!data.nodes?.length) {
        container.innerHTML = '<p style="color:var(--muted)">暂无笔记引用关系</p>';
        return;
      }
      // 构建邻接表
      const adj = new Map();
      const inDeg = new Map();
      for (const n of data.nodes) {
        adj.set(n.id, []);
        inDeg.set(n.id, 0);
      }
      for (const e of data.edges) {
        if (adj.has(e.source)) adj.get(e.source).push(e.target);
        inDeg.set(e.target, (inDeg.get(e.target) || 0) + 1);
      }
      // 找出被引用最多的笔记（核心节点）
      const sorted = [...data.nodes].sort((a, b) => (inDeg.get(b.id) || 0) - (inDeg.get(a.id) || 0));
      const missing = new Set(data.nodes.filter((n) => n.missing).map((n) => n.id));
      const byId = new Map(data.nodes.map((n) => [n.id, n]));
      const nodeName = (id) => byId.get(id)?.title || id;
      const nodeHtml = (id) => missing.has(id)
        ? `<span style="color:var(--muted)" title="${esc(id)}">${esc(nodeName(id))}（不存在）</span>`
        : `<a href="#" class="graph-link" data-rel="${esc(id)}">${esc(nodeName(id))}</a>`;
      let html = `<p style="margin-bottom:12px;"><b>${data.nodes.length}</b> 篇笔记，<b>${data.edges.length}</b> 条引用关系</p>`;
      // 显示核心节点（被引用 >= 2 次，仅存在的笔记）
      const core = sorted.filter((n) => !missing.has(n.id) && (inDeg.get(n.id) || 0) >= 2);
      if (core.length) {
        html += '<div style="margin-bottom:12px;"><b>核心笔记（被引用 ≥2 次）：</b><ul style="margin:4px 0;">';
        for (const n of core) {
          html += `<li>${nodeHtml(n.id)} <span style="color:var(--muted)">（被引用 ${inDeg.get(n.id)} 次）</span></li>`;
        }
        html += '</ul></div>';
      }
      // 显示所有引用关系
      html += '<b>引用关系：</b><ul style="margin:4px 0;">';
      for (const e of data.edges) {
        html += `<li>${nodeHtml(e.source)} → ${nodeHtml(e.target)}</li>`;
      }
      html += '</ul>';
      container.innerHTML = html;
      // 绑定链接点击
      container.querySelectorAll('.graph-link').forEach((a) => {
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          const rel = a.dataset.rel;
          if (rel) {
            $('#dialog-links').classList.add('hidden');
            openNote(rel);
          }
        });
      });
    } catch (e) {
      container.innerHTML = `<p style="color:var(--danger)">加载失败: ${esc(e.message)}</p>`;
    }
  }

  // ---------- 侧栏折叠 / 移动端抽屉 ----------
  const mqMobile = window.matchMedia ? window.matchMedia('(max-width: 820px)') : null;
  function isMobileLayout() { return !!(mqMobile && mqMobile.matches); }
  function closeMobileSidebar() { document.body.classList.remove('sidebar-open'); }

  function applySidebarState() {
    const layout = $('#layout');
    if (!layout) return;
    if (isMobileLayout()) {
      // 手机上侧栏是抽屉：忽略桌面端的“收起”状态
      layout.classList.remove('sidebar-collapsed');
      closeMobileSidebar();
    } else {
      document.body.classList.remove('sidebar-open');
      layout.classList.toggle('sidebar-collapsed', !!ui.sidebarCollapsed);
    }
    const btn = $('#btn-toggle-sidebar');
    if (btn) btn.title = isMobileLayout() ? '打开笔记目录' : (ui.sidebarCollapsed ? '展开笔记目录' : '收起笔记目录');
  }

  function toggleSidebar() {
    if (isMobileLayout()) {
      document.body.classList.toggle('sidebar-open');
      return;
    }
    ui.sidebarCollapsed = !ui.sidebarCollapsed;
    saveUI();
    applySidebarState();
  }

  // ---------- AI panel toggle ----------
  function applyAiPanelState() {
    const panel = $('#ai-panel');
    if (!panel) return;
    panel.classList.toggle('ai-collapsed', ui.aiCollapsed);
  }

  function toggleAiPanel() {
    ui.aiCollapsed = !ui.aiCollapsed;
    saveUI();
    applyAiPanelState();
  }

  // ---------- bindings ----------
  function bindEvents() {
    $('#search-btn').addEventListener('click', () => {
      const q = $('#search-input').value.trim();
      if (q) runSearch(q);
    });
    $('#search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const q = $('#search-input').value.trim();
        if (q) runSearch(q);
      }
    });
    $('#btn-clear-search').addEventListener('click', () => {
      $('#search-input').value = '';
      clearSearch();
      if (state.currentRel) openCurrentNote();
      else selectDir(state.currentDir || '');
    });
    $('#btn-rescan').addEventListener('click', async () => {
      toast('正在重新扫描...');
      watchIndexProgress().catch(() => {});
      await api('/api/rescan', { method: 'POST' });
      await Promise.all([loadTree(), loadTags(), loadStats()]);
      toast('重新扫描完成');
    });

    $('#btn-edit').addEventListener('click', openEditor);
    $('#btn-save-code').addEventListener('click', saveCodeFile);
    $('#btn-cancel-code').addEventListener('click', cancelCodeEdit);
    $('#btn-new').addEventListener('click', newNote);
    $('#btn-move').addEventListener('click', openMoveDialog);
    $('#btn-delete').addEventListener('click', deleteNote);
    $('#btn-review-enroll').addEventListener('click', () => toggleReviewEnroll(state.currentRel));

    // 预览区复制公式：把渲染后的公式还原为 $..$ / $$..$$ 源码，粘贴进编辑器可直接成为公式节点
    document.addEventListener('copy', (e) => {
      const noteBody = $('#note-body');
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !noteBody) return;
      const range = sel.getRangeAt(0);
      if (!noteBody.contains(range.commonAncestorContainer)) return;
      const inOf = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('.math-inline, .math-block');
      const startMath = inOf(range.startContainer);
      const endMath = inOf(range.endContainer);
      // 选区起止都在同一个公式元素内（选中了整段公式）时才接管
      if (!startMath || startMath !== endMath) return;
      const latex = startMath.getAttribute('data-latex');
      if (!latex) return;
      const out = startMath.classList.contains('math-block') ? '$$\n' + latex + '\n$$' : '$' + latex + '$';
      e.preventDefault();
      e.clipboardData.setData('text/plain', out);
    });

    $('#btn-cover').addEventListener('click', () => {
      ui.coverOn = !ui.coverOn;
      saveUI();
      applyCover();
    });
    $('#viewer-cover').addEventListener('click', (e) => {
      const a = e.target.closest('.cover-item');
      if (!a) return;
      e.preventDefault();
      const el = document.getElementById(a.dataset.target);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    $('#btn-save').addEventListener('click', saveNote);
    $('#btn-cancel-edit').addEventListener('click', cancelEdit);
    $('#file-upload').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files);
      if (!files.length) return;
      for (const file of files) {
        const formData = new FormData();
        formData.append('file', file);
        const upDir = currentUploadDir();
        if (upDir) formData.append('dir', upDir);
        try {
          const res = await fetch('/api/upload', { method: 'POST', body: formData });
          let data;
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            data = await res.json();
          } else {
            const text = await res.text();
            throw new Error(text || '上传失败（服务器返回非 JSON 响应）');
          }
          if (!res.ok) throw new Error(data.error || '上传失败');
          const isImage = data.url.match(/\.(png|jpe?g|gif|webp|svg)$/i);
          const md = isImage ? `![](${data.url})` : `[${data.filename}](${data.url})`;
          if (vditor) vditor.insertValue(md);
          toast('已上传: ' + data.filename);
        } catch (err) {
          toast(err.message, true);
        }
      }
      e.target.value = '';
    });

    $('#btn-ai-classify').addEventListener('click', aiClassify);
    $('#btn-ai-expand-append').addEventListener('click', () => aiExpand('append'));
    $('#btn-ai-expand-new').addEventListener('click', () => aiExpand('new'));
    $('#btn-ai-batch-classify').addEventListener('click', aiBatchClassify);
    $('#btn-review-due').addEventListener('click', loadReviewPlan);
    $('#btn-ai-summary').addEventListener('click', aiSummary);
    $('#btn-ai-quiz').addEventListener('click', aiQuiz);
    $('#btn-ai-ask').addEventListener('click', openAiChat);
    $('#btn-ai-chat-send').addEventListener('click', sendAiChat);
    $('#btn-ai-chat-close').addEventListener('click', closeAiChat);
    $('#btn-ai-toggle').addEventListener('click', toggleAiPanel);
    $('#ai-chat-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendAiChat();
      }
    });

    $('#btn-settings').addEventListener('click', (e) => {
      e.preventDefault();
      openSettings();
    });
    $('#btn-settings-ok').addEventListener('click', saveSettings);
    $('#btn-settings-cancel').addEventListener('click', () => $('#dialog-settings').classList.add('hidden'));
    async function doLogout(locked) {
      await api('/api/logout', { method: 'POST' }).catch(() => {});
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'clear-caches' });
      }
      location.replace(locked ? '/login.html?locked=1' : '/login.html');
    }

    const logoutBtn = $('#btn-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', () => doLogout(false));
    }
    const lockBtn = $('#btn-lock');
    if (lockBtn) {
      lockBtn.addEventListener('click', async () => {
        if (!state.config?.auth?.enabled) {
          toast('请先在设置中启用访问口令后再使用锁定', true);
          openSettings();
          return;
        }
        await doLogout(true);
      });
    }
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 'l') {
        // 不拦截浏览器地址栏默认行为？桌面版没有地址栏；Web 里 Ctrl+L 是地址栏，Cmd+L 也是。
        // 仅在桌面壳或已启用 auth 时谨慎处理：桌面壳用菜单快捷键；网页保留浏览器行为。
        if (window.cognoteDesktop && window.cognoteDesktop.isDesktop) {
          e.preventDefault();
          if (state.config?.auth?.enabled) doLogout(true);
          else { toast('请先在设置中启用访问口令后再使用锁定', true); openSettings(); }
        }
      }
    });

    // 自动更新
    $('#btn-update').addEventListener('click', openUpdateDialog);
    $('#btn-update-close').addEventListener('click', () => $('#dialog-update').classList.add('hidden'));
    $('#btn-update-apply').addEventListener('click', applyUpdate);
    $('#btn-check-update').addEventListener('click', async (e) => {
      e.preventDefault();
      const b = $('#btn-check-update');
      b.disabled = true;
      b.textContent = '检查中…';
      try {
        const d = await checkUpdate(false);
        if (d && d.updateAvailable) openUpdateDialog();
      } finally {
        b.disabled = false;
        b.textContent = '检查更新';
      }
    });

    // 云端同步
    $('#cloud-badge').addEventListener('click', () => {
      if (!state.config?.cloud?.enabled) openSettings();
      else cloudSyncNow(true);
    });
    $('#btn-cloud-test').addEventListener('click', testCloudConnection);
    $('#btn-cloud-sync-now').addEventListener('click', () => cloudSyncNow(true));

    // 主题切换（顶栏菜单 + 设置色板共用 data-theme-opt）
    $('#btn-theme').addEventListener('click', (e) => {
      e.stopPropagation();
      $('#theme-menu').classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      const opt = e.target instanceof Element ? e.target.closest('[data-theme-opt]') : null;
      if (opt) {
        setTheme(opt.dataset.themeOpt);
        const menu = $('#theme-menu');
        if (menu) menu.classList.add('hidden');
        return;
      }
      const menu = $('#theme-menu');
      if (menu && !menu.classList.contains('hidden')
        && !(e.target instanceof Element && e.target.closest('.theme-wrap'))) {
        menu.classList.add('hidden');
      }
    });
    // AI 服务商切换 & 刷新模型列表
    $('#cfg-ai-provider').addEventListener('change', () => {
      const provider = $('#cfg-ai-provider').value;
      const defaults = providerDefaults[provider] || {};
      $('#cfg-baseurl').value = defaults.baseUrl || '';
      loadModelList(provider, defaults.baseUrl || '', '', defaults.model || '');
    });
    $('#cfg-model-select').addEventListener('change', () => {
      const input = $('#cfg-model-input');
      input.style.display = $('#cfg-model-select').value === '__custom__' ? '' : 'none';
      if ($('#cfg-model-select').value === '__custom__') input.focus();
    });
    $('#btn-refresh-models').addEventListener('click', () => {
      const provider = $('#cfg-ai-provider').value;
      loadModelList(provider, $('#cfg-baseurl').value, $('#cfg-apikey').value, getSelectedModel());
    });
    // v1.3: 双链图
    $('#btn-show-links').addEventListener('click', openLinkGraph);
    $('#btn-toggle-sidebar').addEventListener('click', toggleSidebar);
    const sidebarOverlay = $('#sidebar-overlay');
    if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeMobileSidebar);
    if (mqMobile && mqMobile.addEventListener) {
      mqMobile.addEventListener('change', () => applySidebarState());
    }
    $('#btn-links-close').addEventListener('click', () => $('#dialog-links').classList.add('hidden'));

    // 复习评分面板
    document.querySelectorAll('.score-btn').forEach((btn) => {
      btn.addEventListener('click', () => markReview(parseInt(btn.dataset.score)));
    });
    $('#btn-review-dismiss').addEventListener('click', () => $('#review-score-panel').classList.add('hidden'));

    $('#btn-move-newfolder').addEventListener('click', newMoveSubfolder);
    $('#btn-move-cancel').addEventListener('click', () => $('#dialog-move').classList.add('hidden'));
    $('#btn-move-ok').addEventListener('click', confirmMove);
    $('#btn-share-ok').addEventListener('click', createShare);
    $('#btn-share-cancel').addEventListener('click', () => $('#dialog-share').classList.add('hidden'));
    $('#btn-share-copy').addEventListener('click', copyShareLink);
    $('#btn-cloud-shares').addEventListener('click', loadCloudShares);

    document.querySelectorAll('.modal').forEach((m) =>
      m.addEventListener('click', (e) => {
        if (e.target === m) m.classList.add('hidden');
      })
    );
  }

  // ---------- init ----------
  async function restoreView() {
    const v = ui.view;
    if (v && v.type === 'note' && relExists(v.rel)) {
      try {
        await openNote(v.rel);
        expandNodePath(v.rel);
        return;
      } catch (e) { /* 笔记可能已被删除或移动 */ }
    } else if (v && v.type === 'dir') {
      selectDir(v.rel || '');
      expandNodePath(v.rel || '');
      return;
    }
    selectDir('');
  }

  // ---------- 索引加载提示 ----------
  // 启动后索引在后台构建（大库/慢盘可能需要数十秒），期间给用户明确提示，
  // 并按「已处理/总数」显示进度；完成后自动隐藏并提示可用。
  let indexWatchTimer = null;
  async function watchIndexProgress() {
    const el = document.getElementById('index-progress');
    const text = document.getElementById('index-progress-text');
    if (!el || !text) return;
    if (indexWatchTimer) clearTimeout(indexWatchTimer);
    let shownAt = 0;
    let wasIndexing = false;
    const tick = async () => {
      let st = null;
      try { st = await api('/api/status'); } catch (_) { /* 服务刚就绪，稍后再试 */ }
      if (st && st.indexing) {
        wasIndexing = true;
        if (el.classList.contains('hidden')) { el.classList.remove('hidden'); shownAt = Date.now(); }
        const p = st.progress;
        let label = '正在建立文档索引';
        if (p && p.phase === 'load') label = '正在加载搜索索引';
        else if (p && p.phase === 'docs') label = '正在读取文档清单';
        else if (p && p.phase === 'diff') label = st.cacheReady ? '已加载缓存，正在校验文件更新' : '正在校验文件更新';
        const count = p && p.total ? ' ' + p.done + '/' + p.total : '';
        text.textContent = label + '…' + count;
        indexWatchTimer = setTimeout(tick, 600);
        return;
      }
      el.classList.add('hidden');
      if (wasIndexing) {
        // 启动时统计/标签可能读到空索引，索引就绪后刷新一次，避免一直显示 0 篇
        try { await Promise.all([loadTags(), loadStats()]); } catch (_) { /* 忽略 */ }
        if (shownAt && Date.now() - shownAt > 3000) toast('文档索引已就绪，可以搜索了');
      }
      indexWatchTimer = null;
    };
    tick();
  }

  async function init() {
    applyTheme();
    bindEvents();
    bindTreeEvents();
    bindTreeDragDrop();
    bindContextMenu();
    applyCover();
    applyAiPanelState();
    applySidebarState();
    await fetchConfig();
    watchIndexProgress().catch(() => {}); // 后台索引进度提示（不阻塞）
    checkUpdate().catch(() => {}); // 启动时静默检查更新（不阻塞初始化）
    try {
      await Promise.all([loadTree(), loadTags(), loadStats()]);
    } catch (e) {
      toast('加载失败: ' + e.message, true);
    }
    await restoreView();
    // PWA 快捷方式（manifest shortcuts）：?action=new / ?action=search
    try {
      const action = new URLSearchParams(location.search).get('action');
      if (action) {
        history.replaceState(null, '', location.pathname);
        if (action === 'new') newNote();
        else if (action === 'search') $('#search-input')?.focus();
      }
    } catch { /* 忽略 */ }
    // 云端同步状态轮询（15 秒）：同步到新内容时自动刷新目录树
    if (state.config?.cloud?.enabled) {
      refreshCloudStatus(true);
      setInterval(() => refreshCloudStatus(true), 15000);
    }
  }

  window.addEventListener('beforeunload', saveUI);

  init();
})();