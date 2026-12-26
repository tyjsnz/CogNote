'use strict';
/* Markdown 规范化回归：粘连闭合围栏拆分、幂等、不误伤、既有规则不回退 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { reporter } = require('./lib');

require('../public/markdown.js');
const normalize = globalThis.normalizeMarkdownSource;
const render = globalThis.renderMarkdown;

const ROOT = path.resolve(__dirname, '..');
const DOC_FIXED = path.join(ROOT, '云端同步/项目方案资料/时光留声产品/Agent开发文档.md');

// 通用夹具：代码块 + 粘连行 + 下一个代码块（粘连行是当前块的闭合）
function glued(gluedLine, tail) {
  return ['```sql', 'CREATE TABLE t (id INT);', ');', gluedLine, '', '```', 'CREATE TABLE u (id INT);', ');', '```', '', tail].join('\n');
}

const cases = [];
function add(name, input, expected) { cases.push({ name, input, expected }); }

// 1. 粘连标题（真实文档 7.2 形态）
add('粘连标题行拆分',
  glued('```## 7.2 family_spaces 家庭空间表', '## 7.3 next'),
  ['```sql', 'CREATE TABLE t (id INT);', ');', '```', '## 7.2 family_spaces 家庭空间表', '', '```', 'CREATE TABLE u (id INT);', ');', '```', '', '## 7.3 next'].join('\n'));

// 2. 粘连中文段落（无 # 前缀）
add('粘连中文段落拆分',
  glued('```孩子档案应遵循最小必要原则。', '## 7.4 next'),
  ['```sql', 'CREATE TABLE t (id INT);', ');', '```', '孩子档案应遵循最小必要原则。', '', '```', 'CREATE TABLE u (id INT);', ');', '```', '', '## 7.4 next'].join('\n'));

// 3. 无空白但含全角标点（真实文档 content_type：形态）
add('无空白含全角标点拆分',
  ['```', 'CREATE TABLE t (id INT);', ');', '```content_type：', '- AUDIO', '', '```', 'CREATE TABLE u (id INT);', ');', '```'].join('\n'),
  ['```', 'CREATE TABLE t (id INT);', ');', '```', 'content_type：', '- AUDIO', '', '```', 'CREATE TABLE u (id INT);', ');', '```'].join('\n'));

// 4. 合法开块不误伤（块外带 info string）
add('块外带语言开块不误伤',
  ['```sql', 'SELECT 1;', '```', '', '```## 任意标题', '', '```', 'body', '```'].join('\n'),
  ['```sql', 'SELECT 1;', '```', '', '```## 任意标题', '', '```', 'body', '```'].join('\n'));

// 5. 块内合法代码内容不误伤（纯 ASCII 无空白）
add('块内语言标识行不拆',
  ['```md', 'text', '```js', 'code', '```', 'after'].join('\n'),
  ['```md', 'text', '```js', 'code', '```', 'after'].join('\n'));

// 6. 剩余围栏标记数为奇数时不拆（保守，不制造新错位）
add('剩余标记为奇数不拆',
  ['```', 'a', '```lang attr text', 'b', '```', 'c'].join('\n'),
  ['```', 'a', '```lang attr text', 'b', '```', 'c'].join('\n'));

// 7. 短反引号闭合围栏不得短于开块（ticks 条件）
add('反引号数不足不拆',
  ['````', 'a', '```some glued text here', 'b', '````'].join('\n'),
  ['````', 'a', '```some glued text here', 'b', '````'].join('\n'));

// 8. 幂等 + 既有规则回归
const legacy = '^^残留\n**`PARAM`**``\n1.\t内容\n- \t项目\n';
add('既有规则回归（^^/行尾反引号/Tab 缩进）',
  legacy,
  '残留\n**`PARAM`**\n1. 内容\n- 项目\n');
add('CRLF 归一', 'a\r\nb\r\n', 'a\nb\n');
add('围栏内不清理（代码里的 ^^ 保留）',
  ['```', 'x ^^ y ``', '```'].join('\n'),
  ['```', 'x ^^ y ``', '```'].join('\n'));

(async () => {
  const r = reporter();

  for (const c of cases) {
    const out = normalize(c.input);
    r.ok(out === c.expected, c.name, JSON.stringify(out));
    r.ok(normalize(out) === out, c.name + '（幂等）');
  }

  // 真实文档：坏形态（还原）→ 规范化结果与手工修复版逐字节一致
  if (fs.existsSync(DOC_FIXED)) {
    const fixed = fs.readFileSync(DOC_FIXED, 'utf8');
    r.ok(normalize(fixed) === fixed, '已修复真实文档零变化（不误伤）');
    const targets = [
      '## 7.2 family_spaces 家庭空间表', '## 7.3 children 孩子档案表',
      '孩子档案应遵循最小必要原则，不收集无关身份信息。涉及未满14周岁儿童个人信息时，必须落实专门保护要求。',
      'content_type：', '数据库仅保存对象存储 Key，不保存公开文件 URL。',
      '## 7.7 time_capsules 时间胶囊表', '## 7.8 capsule_memories 胶囊内容关联表',
      '## 7.9 delivery_logs 交付日志表', '## 7.10 orders 订单表', '## 7.11 products 商品表',
      '## 7.12 user_entitlements 用户权益表', '## 7.13 consent_records 用户授权记录表',
      '还需要补充：', '异常状态：', '状态定义：', '处理逻辑：', '错误返回：',
      '## 9.1 用户接口', '后续可更换不同服务商，不影响业务代码。', '## 10.4 AI 数据安全',
    ];
    const lines = fixed.split('\n');
    const broken = [];
    let gluedCount = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === '```' && i + 1 < lines.length && targets.includes(lines[i + 1])) {
        broken.push('```' + lines[i + 1]);
        i++;
        gluedCount++;
      } else broken.push(lines[i]);
    }
    r.ok(gluedCount === 20, '还原出 20 处粘连（与修复记录一致）', gluedCount);
    r.ok(normalize(broken.join('\n')) === fixed, '坏文档规范化后与修复版逐字节一致');
  } else {
    r.ok(false, '真实文档样本存在');
  }

  // 渲染断言：标题渲染为 <h2> 且不在代码块内
  const sample = glued('```## 7.2 family_spaces 家庭空间表', 'end');
  const html = render(sample);
  r.ok(/<h2 id="toc-\d+">7\.2 family_spaces 家庭空间表<\/h2>/.test(html), '标题渲染为 h2', html.slice(0, 300));
  const h2Idx = html.indexOf('<h2');
  const before = html.slice(0, Math.max(h2Idx, 0));
  const opens = (before.match(/<pre>/g) || []).length;
  const closes = (before.match(/<\/pre>/g) || []).length;
  r.ok(h2Idx >= 0 && opens === closes, '标题不在代码块内', `h2=${h2Idx} opens=${opens} closes=${closes}`);

  const fail = r.summary('Markdown 粘连围栏规范化回归');
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('❌ ' + ((err && err.stack) || err));
  process.exit(1);
});
