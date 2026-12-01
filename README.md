# Cognote

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-brightgreen.svg)](https://nodejs.org)
[![GitHub](https://img.shields.io/badge/GitHub-tyjsnz%2FCogNote-181717?logo=github)](https://github.com/tyjsnz/CogNote)

> 🌐 官网 / 下载：<https://cognote.flacn.net> · 💻 源码：<https://github.com/tyjsnz/CogNote>

针对个人 Markdown 知识笔记的**本地 Web 智能笔记系统**：自动扫描归类、中文全文检索、AI 知识扩展、快速复习自测，并可在 Web 端直接新建/编辑 Markdown 笔记和代码文件。

## 下载（发行版）

官方页面提供 **Windows / macOS / Linux 三平台绿色便携包**（内置 Node.js 运行时，解压即用，无需安装任何环境）：

| 平台 | 文件 |
|------|------|
| Windows x64 | `Cognote-v1.0.5-windows-x64.zip` |
| macOS（Apple 芯片） | `Cognote-v1.0.5-macos-arm64.zip` |
| macOS（Intel） | `Cognote-v1.0.5-macos-x64.zip` |
| macOS 桌面版（Apple 芯片，dmg） | `Cognote-1.0.5-macos-arm64.dmg` |
| macOS 桌面版（Intel，dmg） | `Cognote-1.0.5-macos-x64.dmg` |
| Linux x64 | `Cognote-v1.0.5-linux-x64.zip` |
| 云同步服务端（自建） | `Cognote-Sync-Server-v1.0.5.zip` |

- 页面源码见 [`site/`](site/)（`index.html` 功能介绍与下载 + `deploy.html` 自建云同步部署教程）；
- 源码仓库：<https://github.com/tyjsnz/CogNote>（MIT 协议，欢迎 Issue / PR）；
- 发行包用 `scripts/build-packages.sh` 构建，产物与 SHA256 校验和在 `dist/release/`。

> **云同步需自建服务**：Cognote 不提供官方云端。多设备同步需要你自行部署 `sync-server/`
> （零依赖 Node.js，步骤见官网「自建云同步部署」页或 [`sync-server/README.md`](sync-server/README.md)），
> 再在客户端「设置 → 云端同步」填写服务器地址与 Token。

## 桌面应用（Electron，可选）

除浏览器模式外，Cognote 也提供**独立桌面窗口**（Electron）：打开后是原生应用窗口（Dock/任务栏图标、
原生菜单与快捷键），不再出现浏览器地址栏和标签页；现有笔记/搜索/双链/AI/同步/分享功能完全复用。

```bash
npm install                 # 安装依赖（首次）
npm run desktop             # 开发模式启动桌面版
npm run desktop:pack:mac    # 打包 macOS（dmg + zip）
npm run desktop:pack:win    # 打包 Windows（nsis + zip，需在 Windows 或 CI 上执行）
npm run desktop:pack:linux  # 打包 Linux（AppImage + zip，需在 Linux 或 CI 上执行）
```

- 产物在 `dist/desktop/`；macOS 本地打包为未签名版本（首次打开需右键 → 打开）
- 桌面版数据目录（配置/索引/窗口状态）：
  macOS `~/Library/Application Support/Cognote`、Windows `%APPDATA%\Cognote`、Linux `~/.config/Cognote`
- 首次启动默认笔记目录 `~/Documents/Cognote`，可在「设置」中改为已有笔记目录
- **自动更新**：桌面版已接入 electron-updater（更新源 `https://cognote.flacn.net/downloads/desktop/`）。
  Windows 安装版 / Linux AppImage 开箱即用；macOS 自动更新需应用签名，未签名时会提示手动下载
- 打包与发布（含 Windows/Linux 步骤、`latest*.yml` 上传要求）见 [`docs/desktop-build.md`](docs/desktop-build.md)

## 痛点与解决

| 痛点 | 本工具方案 |
|------|-----------|
| 笔记散落多目录，查询不便 | 自动递归扫描，按目录树 + 标签组织，一键全文检索 |
| 中文搜索难（分词/倒排） | 自建中文 bigram + 英文分词倒排索引，TF-IDF 加权排序 |
| 知识孤立，缺少体系化扩展 | AI 一键扩展笔记、推荐分类、打标签 |
| 复习效率低 | AI 生成"一页纸复习摘要"与自测题 |
| 改笔记要在本地找文件 | 浏览器内 Markdown 编辑（编辑/预览双栏）+ 实时落盘 |

## 技术栈

- **后端零依赖**：仅需 Node.js ≥ 22（内置 `http`、`fetch`、`fs`、`exec`）
- 后端：原生 Node HTTP 服务 + 内存倒排索引
- 前端：原生 HTML/CSS/JS 单页应用 + 自写轻量 Markdown 渲染器
- **编辑器：Tiptap**（基于 ProseMirror，WYSIWYG 所见即所得）
- **代码编辑器：Monaco Editor**（VS Code 内核，用于代码文件编辑）
- **数学公式：KaTeX**（自定义 Tiptap 节点扩展，实时渲染 LaTeX）
- AI：DeepSeek / OpenAI / Claude / Moonshot / 智谱 / 通义千问 / Ollama（本地）/ 自定义（OpenAI 兼容协议）

## 目录结构

```
cognote/
├── config.example.json  # 配置模板（复制为 config.json 后填写）
├── server.js            # HTTP 服务入口 + API 路由
├── src/
│   ├── tokenize.js      # 中文 bigram + 英文分词
│   ├── indexer.js       # 扫描 md、提取标题/标签/目录、构建倒排索引
│   ├── search.js        # 全文检索（TF-IDF、字段加权、摘要高亮）
│   ├── notes.js         # 笔记 CRUD、移动、目录树、路径安全
│   ├── cloudsync.js     # 云端同步引擎（差异同步 / 冲突副本）
│   └── ai.js            # AI 封装：归类/扩展/摘要/自测/问答
├── sync-server/         # 云端同步服务端（部署到服务器，零依赖）
├── site/                # 官网页面（功能介绍 / 下载 / 自建云同步部署教程）
├── scripts/
│   ├── rescan.js        # 命令行重新扫描
│   └── build-packages.sh # 构建三平台绿色便携包 + SHA256 校验和
└── public/              # 前端单页应用
```

## 快速开始

### 1. 安装

```bash
git clone https://github.com/tyjsnz/CogNote.git
cd CogNote
npm install  # 无需额外依赖，此步可跳过
```

需要 **Node.js >= 22**（`node -v` 验证）。

### 2. 配置

```bash
cp config.example.json config.json
```

编辑 `config.json`，填写你的笔记目录和 AI API Key：

```json
{
  "notesDirs": ["/path/to/your/notes"],
  "port": 8570,
  "ai": {
    "provider": "deepseek",
    "apiKey": "sk-你的key",
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-chat"
  }
}
```

支持的 AI 服务商：DeepSeek、OpenAI (GPT)、Anthropic (Claude)、Moonshot (Kimi)、智谱 (GLM)、通义千问 (Qwen)、自定义 (OpenAI 兼容)。

也可在 Web 界面右上角 ⚙️ 中在线配置。

### 3. 启动

```bash
npm start
# macOS 用户可双击 start.command
# Windows 用户可双击 start.bat
```

浏览器打开 **http://127.0.0.1:8570**

> 未配置 API Key 时，笔记浏览/检索/编辑全部可用；仅 AI 功能提示配置 Key。

## 功能说明

### 笔记浏览与检索
- 左侧**目录树**展示全部分类，点击文件夹筛选、点击笔记打开
- 顶栏**全文搜索**：支持中英文混搜，结果按相关度排序并高亮
- **右键菜单**：新建/编辑/归类/重命名（笔记与分类）/删除/打开本地位置
- **拖拽移动**：目录树中直接拖动笔记/分类到目标分类；拖到笔记上即放入其子笔记目录
- **进行中提示**：移动/重命名等耗时操作显示 spinner 进度提示，完成或失败后反馈结果
- **三主题界面**：浅色 / 深色 / 暖纸色，可跟随系统，顶栏 🎨 菜单或设置面板切换

### Markdown 编辑（Tiptap）
- **WYSIWYG 所见即所得**编辑，格式工具栏：加粗、斜体、删除线、代码、标题、列表、任务列表、引用、代码块、链接、图片
- **KaTeX 数学公式**：行内 `$...$` 和块级 `$$...$$` 实时渲染，点击编辑，符号面板快捷输入
- **图片管理**：粘贴/拖拽/按钮上传，自动存储到 `_attachments/`，保存时清理已删除图片
- 标题 / 标签(frontmatter) / 正文分离；保存实时落盘
- **选区 AI**：选中文字右键即可「AI 解释与扩展 / 改写润色」，结果一键**替换选中**或**插入到下方**
- **源码模式**切换保持可用（textarea 直接编辑 Markdown）

### 代码文件支持
- 扫描索引 80+ 种代码文件类型（JS/TS/Python/Go/Rust/Java/C/C++/Shell/Ruby/PHP 等）
- **Monaco Editor** 代码编辑器（VS Code 内核）：语法高亮、自动补全、代码折叠、括号匹配
- **highlight.js** 语法高亮显示：行号、语言标识、高亮样式随界面主题切换
- 代码文件保存保留原始格式，不处理 Markdown frontmatter

### AI 智能归类
- 分析当前笔记，返回建议分类、标签、摘要、关键词
- 可一键应用到笔记

### AI 知识扩展
- **追加到当前**：扩展内容写入原笔记末尾
- **生成新笔记**：生成独立的扩展文档

### 复习与自测
- 「复习摘要」：一页纸重点/命令/易错点/自测题
- 「生成自测题」：基于当前笔记及同分类笔记生成问答
- 「问答」：就笔记内容向 AI 提问，回答标注来源

## 云端同步（多设备）

保留全部本地功能，额外提供可选的多设备同步：

1. **服务端**：把 `sync-server/` 部署到自己的服务器（零依赖，Node 16+），
   详见 [`sync-server/README.md`](sync-server/README.md)。部署后得到地址
   `http://你的服务器/knowledge-sync` 和 Token。
2. **客户端**：打开设置 → ☁️ 云端同步，填入地址与 Token，启用并保存。
3. 目录树出现「☁️ 云端同步」根分类，在它下面新建的分类、笔记、图片会自动上传；
   其它电脑配置同一地址 + Token 后即同步同一份云端笔记。

- **自动同步**：笔记保存/删除后 3 秒内增量上传；按设置的间隔（默认 60 秒）拉取云端变更；
  顶栏 ☁️ 徽标显示状态，点击可立即同步。
- **冲突处理**：两台电脑同时改同一篇笔记时按修改时间新者胜，旧版本保存为
  `笔记 (冲突 20261025-153000).md`，不会丢内容。
- **存储位置**：云端笔记在本机是普通目录（默认程序目录下 `云端同步/`，可在设置中修改），
  服务端就是 `data/files/` 下的普通文件，随时可备份或迁移。
- **端到端加密（可选）**：设置 → 云端同步 → 勾选「🔒 云端内容端到端加密」并设置
  加密口令后，上传的笔记内容在本地用口令派生的 AES-256-GCM 密钥加密，云端服务器
  **只存密文、无法阅读正文**；本地始终为明文，搜索/索引/双链不受影响。
  - 所有设备必须输入**同一个加密口令**才能同步；
  - 文件名与目录结构在云端仍可见（第一期不做路径加密）；
  - 开启加密后已有分享仍是旧明文快照，建议删除后重新创建；
  - 加密分享使用独立的「查看密码」打包上传，访问者输密码、服务端现场解密渲染；
  - **忘记加密口令 = 云端副本不可读**（本地明文不受影响，可换口令重新上传）。

## 手机 / PWA

同一套前端支持手机浏览器，也可以「添加到主屏幕」作为 PWA 独立运行：

- **移动端布局**：≤820px 时目录改为抽屉（左上 ☰ 打开、点遮罩关闭、打开笔记自动收起），
  搜索框独占一行，笔记操作按钮换行不溢出，正文隐藏标题目录；编辑器默认单栏，
  需要预览时点工具栏预览按钮；目录树长按 = 右键菜单（新建分类 / 重命名 / 删除等）。
- **离线外壳**：`public/manifest.webmanifest` + `public/sw.js` 缓存应用外壳与静态资源，
  断网时仍能打开界面；笔记内容仍以联网读取为准。
- **访问口令**：公网部署必须在配置中开启鉴权，否则任何能访问端口的人都能读写笔记：

```json
"auth": { "enabled": true, "password": "你的口令", "sessionDays": 30 }
```

  开启后未登录的 API 请求返回 401、页面自动跳转登录页；登录状态为 HMAC 签名 Cookie
  （HttpOnly / SameSite=Lax，HTTPS 下 Secure），同一 IP 连续输错 8 次锁定 10 分钟。
  桌面本地实例（`host: 127.0.0.1`）默认不开启，不影响原有使用。

- **推荐部署**：在服务器上再跑一个实例，作为云同步客户端指向同一台 sync-server，
  手机端的新建/编辑会经云同步回流到桌面（需要 HTTPS，PWA 才能安装）：

```bash
docker run -d --name cognote-app --restart unless-stopped --network host \
  -e KB_DATA_DIR=/data -e COGNOTE_DESKTOP=1 \
  -v /path/to/cognote-app:/app:ro -v /path/to/data:/data \
  -w /app node:22-alpine node server.js
```

  数据目录里的 `config.json` 将 `notesDir` 与 `cloud.dir` 指向同一个目录（例如 `/data/notes`），
  再填入 sync-server 地址、Token 与加密口令即可。

## API 一览

| 方法 | 路径 | 说明 |
|------|------|------|
| GET  | /api/auth | 鉴权状态（是否启用 / 当前是否已登录） |
| POST | /api/login | 口令登录（设置 HttpOnly 会话 Cookie） |
| POST | /api/logout | 退出登录 |
| GET  | /api/status | 索引构建进度 |
| GET  | /api/tree | 笔记目录树 |
| GET  | /api/search?q= | 全文检索 |
| GET  | /api/note?rel= | 读取笔记 |
| PUT  | /api/note | 新建/保存笔记 |
| POST | /api/note/move | 移动/归类 |
| POST | /api/note/delete | 删除 |
| POST | /api/classify | AI 归类建议 |
| POST | /api/expand | AI 知识扩展 |
| POST | /api/summarize | AI 复习摘要 |
| POST | /api/quiz | AI 自测题 |
| POST | /api/ask | AI 问答 |
| POST | /api/ai/assist | 选区 AI（explain/rewrite） |
| POST | /api/rescan | 重建索引 |
| GET/POST | /api/config | 读取/保存配置 |
| GET  | /api/links | 笔记引用关系图 |
| POST | /api/upload | 上传附件（图片等） |
| DELETE | /api/attachment | 删除附件 |
| GET  | /api/ai/models | 获取 AI 模型列表 |
| GET  | /api/cloud/status | 云端同步状态 |
| POST | /api/cloud/config | 保存云端同步配置（地址/Token/目录/间隔） |
| POST | /api/cloud/sync | 立即同步 |

## 路线图

- [x] **v1.0** 核心：扫描索引、全文检索、笔记 CRUD、AI 归类/扩展/复习/问答
- [x] **v1.1** 索引持久化：增量更新，加快大库冷启动
- [x] **v1.2** 批量归类：全库分析生成调整建议报告
- [x] **v1.3** 双链与图：笔记引用关系视图
- [x] **v1.4** 复习计划：遗忘曲线每日复习清单
- [x] **v1.5** 代码文件：80+ 语言扫描/高亮/编辑（Monaco Editor）
- [x] **v1.6** 编辑器升级：Tiptap WYSIWYG + 格式工具栏 + 图片管理 + KaTeX 公式
- [x] **v1.7** 界面重设计：Apple 风格 + 浅色/深色/暖纸三主题（可跟随系统）
- [x] **v1.8** 选区 AI：右键解释/改写 → 透明弹出层 → 替换选中或插入下方
- [x] **v1.9** 目录树拖拽移动：笔记/分类拖入目标分类，拖到笔记上放入其子笔记
- [x] **v1.10** 目录树体验：移动/重命名进行中提示、分类右键重命名（含同名笔记防呆）

## 常见问题

- **端口被占用**：修改 `config.json` 的 `port`。
- **笔记不显示**：检查 `notesDirs` 是否正确。
- **AI 报错**：确认 `apiKey` 已填写且有效。
- **NAS/云盘超时**：确保网络存储已挂载，或增加 `timeoutMs` 配置。

## License

[MIT](LICENSE)
