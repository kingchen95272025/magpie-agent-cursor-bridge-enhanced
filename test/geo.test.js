import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {version} from '../version.js';

// GEO（生成式引擎优化）守护测试：官网结构化数据必须与可见文本一致，
// 版本 / 日期在多处保持同步，AI 抓取入口（robots / sitemap / llms.txt）齐全。
// 维护说明见 docs/geo.md。

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/';
const REPO = 'https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced';
const INSTALL = `github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v${version}`;

const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
const exists = (rel) => fs.existsSync(path.join(repoRoot, rel));

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

const plain = (html) => decodeEntities(String(html).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

function parseJsonLd(html) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/g)];
  assert.equal(blocks.length, 1, '首页应只有 1 个 JSON-LD 块');
  return JSON.parse(blocks[0][1]);
}

function byType(nodes, type) {
  return nodes.find((node) => [].concat(node['@type']).includes(type));
}

function visibleFaq(html) {
  return [...html.matchAll(/<article class="faq-item"[^>]*>\s*<h3>([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>\s*<\/article>/g)]
    .map((m) => ({q: plain(m[1]), a: plain(m[2])}));
}

function visibleQuickSteps(html) {
  const quick = html.match(/<div class="quick">([\s\S]*?)<\/section>/);
  assert.ok(quick, '缺少快速上手卡片区');
  return quick[1]
    .split(/<div class="card">/)
    .slice(1)
    .map((chunk) => {
      const h = chunk.match(/<h3>([\s\S]*?)<\/h3>/);
      const text = [...chunk.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => plain(m[1])).filter(Boolean).join(' ');
      return {name: plain(h ? h[1] : '').replace(/^\d+\.\s*/, ''), text};
    })
    .filter((step) => step.name);
}

const visibleText = (html) => plain(html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' '));
const metaKeywords = (html) => (html.match(/<meta name="keywords" content="([^"]*)"/) || [, ''])[1];
const pageTitle = (html) => decodeEntities((html.match(/<title>([\s\S]*?)<\/title>/) || [, ''])[1]);
const pageDescription = (html) => decodeEntities((html.match(/<meta name="description" content="([^"]*)"/) || [, ''])[1]);

const indexHtml = read('demo/index.html');
const enHtml = read('demo/en.html');
const appHtml = read('demo/app.html');
const llmsTxt = read('demo/llms.txt');
const llmsFull = read('demo/llms-full.txt');
const robotsTxt = read('demo/robots.txt');
const sitemapXml = read('demo/sitemap.xml');
const readme = read('README.md');
const readmeEn = read('README.en.md');
const pkg = JSON.parse(read('package.json'));
const integrity = JSON.parse(read('integrity.json'));
const ld = parseJsonLd(indexHtml);
const graph = ld['@graph'];
const webSite = byType(graph, 'WebSite');
const software = byType(graph, 'SoftwareApplication');
const faqPage = byType(graph, 'FAQPage');
const howTo = byType(graph, 'HowTo');
const enLd = parseJsonLd(enHtml);
const enGraph = enLd['@graph'];
const enWebSite = byType(enGraph, 'WebSite');
const enSoftware = byType(enGraph, 'SoftwareApplication');
const enFaqPage = byType(enGraph, 'FAQPage');
const enHowTo = byType(enGraph, 'HowTo');

const ZH_KEYWORDS = ['cursor', 'cursor 免费', 'cursor 自定义模型', 'cursor byok', 'cursor app', 'cursor 远程控制'];
const EN_KEYWORDS = ['cursor', 'cursor free', 'cursor custom models', 'cursor byok', 'cursor app', 'cursor remote control'];

test('首页 head：canonical / robots / OG / Twitter 与规范 URL 一致', () => {
  assert.match(indexHtml, /<html lang="zh-CN">/);
  assert.match(indexHtml, new RegExp(`<link rel="canonical" href="${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
  assert.match(indexHtml, /<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1/);
  assert.match(indexHtml, new RegExp(`<meta property="og:url" content="${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
  assert.match(indexHtml, /<meta property="og:type" content="website">/);
  assert.match(indexHtml, /<meta property="og:image" content="https:\/\/kingchen95272025\.github\.io\/magpie-agent-cursor-bridge-enhanced\/assets\/console-overview\.png">/);
  assert.match(indexHtml, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(indexHtml, /<link rel="sitemap" type="application\/xml" href="sitemap\.xml">/);
  assert.match(indexHtml, /<link rel="alternate" type="text\/markdown" href="llms\.txt"/);
  assert.match(indexHtml, /<meta name="description" content="[^"]+"/);
  assert.match(indexHtml, new RegExp(`<meta name="author" content="kingchen95272025">`));
});

test('JSON-LD：@graph 节点齐全且 @id 唯一', () => {
  assert.equal(ld['@context'], 'https://schema.org');
  for (const [name, node] of Object.entries({WebSite: webSite, SoftwareApplication: software, FAQPage: faqPage, HowTo: howTo, Person: byType(graph, 'Person')})) {
    assert.ok(node, `缺少 ${name} 节点`);
  }
  const ids = graph.map((n) => n['@id']).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, 'JSON-LD @id 不应重复');
  assert.equal(webSite.url, BASE);
  assert.equal(webSite.inLanguage, 'zh-CN');
  assert.deepEqual(webSite.about, {'@id': software['@id']});
});

test('JSON-LD SoftwareApplication：版本 / 协议 / 仓库 / 相关项目与事实一致', () => {
  assert.equal(software.softwareVersion, version);
  assert.equal(software.codeRepository, REPO);
  assert.equal(software.url, BASE);
  assert.equal(software.license, 'https://opensource.org/license/mit');
  assert.equal(software.isAccessibleForFree, true);
  assert.equal(software.offers.price, '0');
  assert.match(software.operatingSystem, /macOS/);
  assert.match(software.operatingSystem, /Windows/);
  assert.match(software.operatingSystem, /Linux/);
  assert.ok(Array.isArray(software.alternateName) && software.alternateName.includes('magpie-agent-cursor-bridge-enhanced'));
  assert.ok(software.featureList.length >= 5);
  const related = software.isRelatedTo.map((r) => r.name).join(' ');
  assert.match(related, /Magpie/);
  assert.match(related, /Cursor Bridge/);
  const app = software.isRelatedTo.find((r) => r.name.includes('Cursor Bridge'));
  assert.equal(app.softwareVersion, appVersion());
  for (const shot of software.screenshot) {
    const rel = shot.replace(BASE, '');
    assert.ok(exists(path.join('demo', rel)), `screenshot 引用的文件不存在：${rel}`);
  }
});

function appVersion() {
  const m = indexHtml.match(/Android App：Cursor Bridge（v(\d+\.\d+\.\d+)）/);
  assert.ok(m, '首页 App 标题缺少版本号');
  return m[1];
}

test('JSON-LD FAQPage：问题与回答逐条等于页面可见 FAQ 文本', () => {
  const visible = visibleFaq(indexHtml);
  assert.ok(visible.length >= 10, `FAQ 至少 10 条，实际 ${visible.length}`);
  const structured = faqPage.mainEntity.map((entry) => ({q: entry.name, a: entry.acceptedAnswer.text}));
  assert.deepEqual(structured, visible);
  assert.equal(new Set(visible.map((v) => v.q)).size, visible.length, 'FAQ 问题不应重复');
  for (const item of visible) {
    assert.ok(item.q.length > 4 && item.a.length > 20, `FAQ 条目过短：${item.q}`);
    assert.doesNotMatch(item.a, /<[^>]+>/, 'FAQ 回答应为纯文本（便于结构化数据精确一致）');
  }
});

test('JSON-LD HowTo：步骤名与快速上手卡片一致，操作要点齐全', () => {
  const steps = visibleQuickSteps(indexHtml);
  assert.equal(steps.length, 4);
  assert.equal(howTo.step.length, steps.length);
  const keywords = [[INSTALL], ['Magpie → Agents', 'Grok Build'], ['127.0.0.1:3580'], ['3590', 'Cursor Bridge']];
  howTo.step.forEach((step, i) => {
    assert.equal(step.position, i + 1);
    assert.equal(step.name, steps[i].name);
    assert.ok(step.text.length > 20, `HowTo 步骤 ${i + 1} 文本过短`);
    for (const kw of keywords[i]) {
      assert.ok(step.text.includes(kw), `HowTo 步骤 ${i + 1} 缺少关键信息：${kw}`);
    }
  });
});

test('首页事实区与版本同步：v<version> / 引擎 / 安装地址 / 更新日期', () => {
  assert.match(indexHtml, new RegExp(`当前版本 v${version.replace(/\./g, '\\.')}（引擎 ${integrity.engineVersion.replace(/\./g, '\\.')}）`));
  for (const haystack of [indexHtml, llmsTxt, llmsFull, readme]) {
    assert.ok(haystack.includes(INSTALL), `缺少当前版本安装地址 ${INSTALL}`);
  }
  assert.ok(llmsTxt.includes(`v${version}`));
  assert.ok(llmsFull.includes(`v${version}`));
  assert.ok(llmsTxt.includes(integrity.engineVersion), 'llms.txt 缺少引擎版本');
  assert.ok(llmsFull.includes(integrity.engineVersion), 'llms-full.txt 缺少引擎版本');
  assert.ok(readme.includes(`当前版本 \`${version}\``), 'README 当前版本未同步');

  const date = software.dateModified;
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(webSite.dateModified, date);
  assert.ok(indexHtml.includes(`最后更新：${date}`), '首页缺少最新更新日期');
  assert.ok(indexHtml.includes(`最后更新 ${date}`), '页脚缺少最新更新日期');
  assert.ok(llmsTxt.includes(`最后更新：${date}`), 'llms.txt 更新日期未同步');
  assert.ok(llmsFull.includes(`最后更新：${date}`), 'llms-full.txt 更新日期未同步');
  assert.ok(sitemapXml.includes(`<lastmod>${date}</lastmod>`), 'sitemap lastmod 未同步');
});

test('App 版本在官网 / README / 文档 / llms.txt 中一致', () => {
  const appVersionString = appVersion();
  assert.match(indexHtml, new RegExp(`Cursor Bridge 当前版本 <strong>v${appVersionString.replace(/\./g, '\\.')}</strong>`));
  assert.ok(indexHtml.includes(`cursor-bridge-${appVersionString}.apk`), '首页 APK 文件名未同步');
  assert.ok(indexHtml.includes(`/releases/tag/v${appVersionString}`), '首页 Release Notes 链接未同步');
  assert.ok(indexHtml.includes(`下载 APK（v${appVersionString}）`), '首页下载按钮版本未同步');
  const apkVersions = [...indexHtml.matchAll(/cursor-bridge-(\d+\.\d+\.\d+)\.apk/g)].map((m) => m[1]);
  assert.ok(apkVersions.length >= 1);
  for (const apkVersion of apkVersions) {
    assert.equal(apkVersion, appVersionString, `首页 APK 文件名版本不一致：${apkVersion}`);
  }
  assert.doesNotMatch(readme, /cursor-bridge-app\/releases\/tag\/v0\.1\.0/, 'README 不应残留旧 App 版本链接');
  for (const [name, text] of Object.entries({
    'README.md': readme,
    'demo/llms.txt': llmsTxt,
    'demo/llms-full.txt': llmsFull,
    'docs/remote-control.md': read('docs/remote-control.md'),
    'docs/project-layers.md': read('docs/project-layers.md')
  })) {
    assert.ok(text.includes(`v${appVersionString}`), `${name} 缺少当前 App 版本 v${appVersionString}`);
  }
  assert.ok(llmsTxt.includes(appVersionString));
});

test('关键信息速览（#facts）与 README FAQ 覆盖核心事实', () => {
  const facts = indexHtml.match(/<section class="section" id="facts">[\s\S]*?<\/section>/);
  assert.ok(facts, '缺少 #facts 关键信息速览');
  for (const term of ['名称', '别名', '当前版本', '适配版本', '支持平台', '前置条件', '开源协议', INSTALL, '3580', '3590', 'Cursor Bridge']) {
    assert.ok(facts[0].includes(term), `#facts 缺少：${term}`);
  }
  for (const term of ['Grok Build（Cursor）', 'magpie-agent-cursor-bridge-enhanced', 'cursor-bridge', '免', 'FAQ']) {
    assert.ok(readme.includes(term), `README 缺少：${term}`);
  }
  assert.match(readme, /### 3\.10 常见问题\n\n\| 问题 \| 简答 \|/, 'README 3.10 应包含用户向问答表');
  assert.ok(readme.includes(`${BASE}#faq`), 'README 应链接官网 FAQ');
  assert.ok(readme.includes(`${BASE}llms.txt`), 'README 应链接 llms.txt');
  assert.ok(readme.includes('[docs/geo.md](docs/geo.md)'), 'README 文档导航应链接 docs/geo.md');
});

test('robots.txt：允许所有爬虫与主流 AI 爬虫，并声明 Sitemap', () => {
  assert.match(robotsTxt, /^User-agent: \*\nAllow: \/$/m);
  for (const bot of ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'Bytespider', 'CCBot']) {
    assert.match(robotsTxt, new RegExp(`User-agent: ${bot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nAllow: /`), `robots.txt 未显式允许 ${bot}`);
  }
  assert.doesNotMatch(robotsTxt, /^Disallow: \/\s*$/m, 'robots.txt 不应全站禁止');
  assert.ok(robotsTxt.includes(`Sitemap: ${BASE}sitemap.xml`));
});

test('sitemap.xml：收录首页、en.html 与 app.html，并声明 hreflang 互链', () => {
  assert.match(sitemapXml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemapXml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.match(sitemapXml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"/);
  assert.ok(sitemapXml.includes(`<loc>${BASE}</loc>`));
  assert.ok(sitemapXml.includes(`<loc>${BASE}en.html</loc>`));
  assert.ok(sitemapXml.includes(`<loc>${BASE}app.html</loc>`));
  for (const lang of ['zh-CN', 'en', 'x-default']) {
    assert.ok(sitemapXml.includes(`<xhtml:link rel="alternate" hreflang="${lang}"`), `sitemap 缺少 hreflang ${lang}`);
  }
  assert.ok(exists('demo/app.html'));
});

test('llms.txt / llms-full.txt：结构、FAQ 与文档链接完整', () => {
  assert.match(llmsTxt, /^# \S/);
  assert.match(llmsTxt, /^> .+/m, 'llms.txt 缺少引言 blockquote');
  for (const heading of ['## 关键事实', '## 核心能力', '## 快速开始', '## 常见问题', '## 文档', '## English summary', '## Optional']) {
    assert.ok(llmsTxt.includes(heading), `llms.txt 缺少 ${heading}`);
  }
  assert.match(llmsFull, /^# \S/);
  for (const link of [
    `${REPO}#readme`,
    `${REPO}/blob/master/docs/faq.md`,
    `${REPO}/blob/master/docs/remote-control.md`,
    'https://github.com/kingchen95272025/cursor-bridge-app',
    `${BASE}app.html?scene=running&conversation=demo-nebula-running`,
    `${BASE}llms-full.txt`
  ]) {
    assert.ok(llmsTxt.includes(link), `llms.txt 缺少链接：${link}`);
  }
  assert.ok(llmsTxt.includes(`${BASE}llms-full.txt`));
  const faq = visibleFaq(indexHtml);
  for (const {q, a} of faq) {
    assert.ok(llmsTxt.includes(`### ${q}\n${a}`), `llms.txt FAQ 与首页不一致：${q}`);
    assert.ok(llmsFull.includes(`### ${q}\n${a}`), `llms-full.txt FAQ 与首页不一致：${q}`);
  }
  const docNames = [...llmsTxt.matchAll(new RegExp(`${REPO}/blob/master/(docs/[a-z0-9-]+\\.md|CHANGELOG\\.md)`, 'g'))].map((m) => m[1]);
  assert.ok(docNames.length >= 10, 'llms.txt 文档链接过少');
  for (const doc of new Set(docNames)) {
    assert.ok(exists(doc) || doc === 'CHANGELOG.md', `llms.txt 引用了不存在的文档：${doc}`);
  }
});

test('app.html：演示页 meta 完整（由 sync-from-control.sh 注入）', () => {
  assert.match(appHtml, /<html lang="zh-CN">/);
  assert.match(appHtml, /<meta name="description" content="[^"]*远程控制在线演示[^"]*">/);
  assert.ok(appHtml.includes(`<link rel="canonical" href="${BASE}app.html">`));
  assert.ok(appHtml.includes(`<meta property="og:url" content="${BASE}app.html">`));
  assert.match(appHtml, /<meta name="robots" content="index, follow">/);
  const sync = read('demo/sync-from-control.sh');
  assert.ok(sync.includes('demo_meta'), 'sync-from-control.sh 应保留 app.html 的 demo meta 注入');
  assert.ok(sync.includes('rel="canonical"'), 'sync-from-control.sh 应注入 canonical');
});

test('首页站内锚点与本地资源引用都有效', () => {
  const ids = new Set([...indexHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const anchors = [...indexHtml.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(anchors.length >= 8);
  for (const anchor of anchors) {
    assert.ok(ids.has(anchor), `站内锚点 #${anchor} 没有对应元素`);
  }
  const localRefs = [...indexHtml.matchAll(/(?:href|src)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((ref) => !/^(?:https?:|mailto:|#|data:|\/\/)/.test(ref));
  assert.ok(localRefs.length >= 10);
  for (const ref of localRefs) {
    const clean = decodeEntities(ref).split(/[?#]/)[0];
    if (!clean) continue;
    assert.ok(exists(path.join('demo', clean)), `首页引用了不存在的本地文件：${ref}`);
  }
  for (const local of ['llms.txt', 'llms-full.txt', 'sitemap.xml']) {
    assert.ok(localRefs.includes(local), `首页应链接 ${local}`);
  }
  assert.ok(exists('demo/robots.txt'));
});

test('package.json 关键词与 docs/geo.md 维护文档', () => {
  for (const kw of ['magpie-plugin', 'cursor', 'cursor-free', 'cursor-custom-models', 'cursor-byok', 'cursor-app', 'cursor-remote-control', 'cursor-bridge', 'grok-build', 'byok', 'remote-control', 'android', 'macos', 'windows', 'linux']) {
    assert.ok(pkg.keywords.includes(kw), `package.json keywords 缺少 ${kw}`);
  }
  const pkgDesc = String(pkg.description || '').toLowerCase();
  for (const term of ['cursor free', 'cursor custom models', 'cursor byok', 'cursor remote control', 'cursor app']) {
    assert.ok(pkgDesc.includes(term), `package.json description 缺少关键词：${term}`);
  }
  assert.equal(pkg.homepage, BASE);
  const geoDoc = read('docs/geo.md');
  assert.ok(geoDoc.includes('GEO') && geoDoc.includes('维护清单'));
  assert.ok(geoDoc.includes('en.html') && geoDoc.includes('README.en.md'), 'docs/geo.md 应记录英文页与英文 README');
  assert.ok(read('docs/README.md').includes('(geo.md)'), 'docs/README.md 应链接 geo.md');
  assert.ok(read('docs/README.md').includes('README.en.md'), 'docs/README.md 应链接 README.en.md');
  assert.ok(read('docs/development.md').includes('docs/geo.md'), 'docs/development.md 应提及 GEO 同步');
});

test('中文关键词覆盖：Cursor 免费 / 自定义模型 / BYOK / App / 远程控制', () => {
  const visible = visibleText(indexHtml).toLowerCase();
  const kwMeta = metaKeywords(indexHtml).toLowerCase();
  const ldKeywords = String(software.keywords || '').toLowerCase();
  const title = pageTitle(indexHtml).toLowerCase();
  const desc = pageDescription(indexHtml).toLowerCase();
  for (const kw of ZH_KEYWORDS) {
    assert.ok(visible.includes(kw), `中文可见内容缺少关键词：${kw}`);
    assert.ok(kwMeta.includes(kw), `首页 meta keywords 缺少：${kw}`);
    assert.ok(ldKeywords.includes(kw), `首页 JSON-LD keywords 缺少：${kw}`);
  }
  for (const kw of ZH_KEYWORDS.slice(1)) {
    assert.ok(title.includes(kw), `中文 <title> 缺少关键词：${kw}`);
    assert.ok(desc.includes(kw), `中文 description 缺少关键词：${kw}`);
  }
  const faqQuestions = visibleFaq(indexHtml).map((x) => x.q.toLowerCase()).join('\n');
  for (const kw of ZH_KEYWORDS.slice(1)) {
    assert.ok(faqQuestions.includes(kw), `中文 FAQ 问题缺少关键词：${kw}`);
  }
  // 按需求找答案区块：六张关键词卡
  const useCases = indexHtml.match(/<section class="section" id="use-cases">[\s\S]*?<\/section>/);
  assert.ok(useCases, '缺少 #use-cases 关键词区块');
  for (const kw of ['Cursor 免费', 'Cursor 自定义模型', 'Cursor BYOK', 'Cursor App', 'Cursor 远程控制', 'Cursor 与 Grok Build']) {
    assert.ok(useCases[0].includes(kw), `#use-cases 缺少关键词卡：${kw}`);
  }
});

test('英文页 en.html：lang / canonical / hreflang 互链 / 标题描述与英文关键词', () => {
  assert.match(enHtml, /<html lang="en">/);
  assert.ok(enHtml.includes(`<link rel="canonical" href="${BASE}en.html">`));
  assert.ok(enHtml.includes(`<meta property="og:url" content="${BASE}en.html">`));
  assert.match(enHtml, /<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1/);
  for (const [lang, url] of [['zh-CN', BASE], ['en', `${BASE}en.html`], ['x-default', BASE]]) {
    assert.ok(enHtml.includes(`<link rel="alternate" hreflang="${lang}" href="${url}">`), `en.html 缺少 hreflang ${lang}`);
    assert.ok(indexHtml.includes(`<link rel="alternate" hreflang="${lang}" href="${url}">`), `index.html 缺少 hreflang ${lang}`);
  }
  assert.ok(enHtml.includes('href="index.html"'), 'en.html 应链接中文页');
  assert.ok(indexHtml.includes('href="en.html"'), 'index.html 应链接英文页');
  assert.ok(enHtml.includes(`<link rel="alternate" type="text/markdown" href="llms.txt"`));

  const visible = visibleText(enHtml).toLowerCase();
  const kwMeta = metaKeywords(enHtml).toLowerCase();
  const ldKeywords = String(enSoftware.keywords || '').toLowerCase();
  const title = pageTitle(enHtml).toLowerCase();
  const desc = pageDescription(enHtml).toLowerCase();
  for (const kw of EN_KEYWORDS) {
    assert.ok(visible.includes(kw), `英文页可见内容缺少关键词：${kw}`);
    assert.ok(kwMeta.includes(kw), `en.html meta keywords 缺少：${kw}`);
    assert.ok(ldKeywords.includes(kw), `en.html JSON-LD keywords 缺少：${kw}`);
  }
  for (const kw of EN_KEYWORDS.slice(1)) {
    assert.ok(title.includes(kw), `英文 <title> 缺少关键词：${kw}`);
    assert.ok(desc.includes(kw), `英文 description 缺少关键词：${kw}`);
  }
  const enFaqQuestions = visibleFaq(enHtml).map((x) => x.q.toLowerCase()).join('\n');
  for (const kw of EN_KEYWORDS.slice(1)) {
    assert.ok(enFaqQuestions.includes(kw), `英文 FAQ 问题缺少关键词：${kw}`);
  }
  const useCases = enHtml.match(/<section class="section" id="use-cases">[\s\S]*?<\/section>/);
  assert.ok(useCases, '英文页缺少 #use-cases 关键词区块');
  for (const kw of ['Cursor free', 'Cursor custom models', 'Cursor BYOK', 'Cursor app', 'Cursor remote control', 'Cursor is now Grok Build']) {
    assert.ok(useCases[0].includes(kw), `英文 #use-cases 缺少关键词卡：${kw}`);
  }
});

test('英文页 JSON-LD：WebSite / SoftwareApplication / FAQPage / HowTo 与可见文本一致', () => {
  assert.equal(enLd['@context'], 'https://schema.org');
  for (const [name, node] of Object.entries({WebSite: enWebSite, SoftwareApplication: enSoftware, FAQPage: enFaqPage, HowTo: enHowTo, Person: byType(enGraph, 'Person')})) {
    assert.ok(node, `en.html 缺少 ${name} 节点`);
  }
  const ids = enGraph.map((n) => n['@id']).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, 'en.html JSON-LD @id 不应重复');
  assert.equal(enWebSite.inLanguage, 'en');
  assert.equal(enWebSite.url, `${BASE}en.html`);
  assert.equal(enSoftware.softwareVersion, version);
  assert.equal(enSoftware.dateModified, software.dateModified);
  assert.equal(enWebSite.dateModified, software.dateModified);
  assert.equal(enFaqPage.inLanguage, 'en');
  assert.equal(enSoftware.codeRepository, REPO);
  const app = enSoftware.isRelatedTo.find((r) => r.name.includes('Cursor Bridge'));
  assert.ok(app && app.softwareVersion === appVersion());

  const visible = visibleFaq(enHtml);
  assert.ok(visible.length >= 12, `英文 FAQ 至少 12 条，实际 ${visible.length}`);
  const structured = enFaqPage.mainEntity.map((entry) => ({q: entry.name, a: entry.acceptedAnswer.text}));
  assert.deepEqual(structured, visible);
  assert.equal(new Set(visible.map((v) => v.q)).size, visible.length, '英文 FAQ 问题不应重复');
  for (const item of visible) {
    assert.doesNotMatch(item.a, /<[^>]+>/, '英文 FAQ 回答应为纯文本');
  }
  const enSteps = visibleQuickSteps(enHtml);
  assert.equal(enSteps.length, 4);
  assert.equal(enHowTo.step.length, 4);
  enHowTo.step.forEach((step, i) => {
    assert.equal(step.position, i + 1);
    assert.equal(step.name, enSteps[i].name);
    assert.ok(step.text.length > 20, `英文 HowTo 步骤 ${i + 1} 文本过短`);
  });
  assert.ok(enHtml.includes(`v${version}`));
  assert.ok(enHtml.includes(INSTALL));
  assert.ok(enHtml.includes(`Last updated ${enSoftware.dateModified}`));
  assert.ok(enHtml.includes(`Cursor Bridge (v${appVersion()})`) || enHtml.includes(`v${appVersion()}`));
  assert.ok(enHtml.includes(`cursor-bridge-${appVersion()}.apk`));
});

test('英文页站内锚点与本地资源引用都有效', () => {
  const ids = new Set([...enHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const anchors = [...enHtml.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(anchors.length >= 8);
  for (const anchor of anchors) {
    assert.ok(ids.has(anchor), `en.html 站内锚点 #${anchor} 没有对应元素`);
  }
  const localRefs = [...enHtml.matchAll(/(?:href|src)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((ref) => !/^(?:https?:|mailto:|#|data:|\/\/)/.test(ref));
  assert.ok(localRefs.length >= 8);
  for (const ref of localRefs) {
    const clean = decodeEntities(ref).split(/[?#]/)[0];
    if (!clean) continue;
    assert.ok(exists(path.join('demo', clean)), `en.html 引用了不存在的本地文件：${ref}`);
  }
});

test('IndexNow 主动推送收录：key 文件、脚本、Pages 工作流与文档', () => {
  const keyFiles = fs.readdirSync(path.join(repoRoot, 'demo')).filter((name) => /^[0-9a-f]{32}\.txt$/.test(name));
  assert.equal(keyFiles.length, 1, 'demo/ 应有且仅有 1 个 IndexNow key 文件（32 位十六进制 .txt）');
  const key = keyFiles[0].replace(/\.txt$/, '');
  const content = fs.readFileSync(path.join(repoRoot, 'demo', keyFiles[0]), 'utf8');
  assert.equal(content, key, 'IndexNow key 文件内容应等于文件名且不含空白');
  const script = read('scripts/indexnow-submit.mjs');
  for (const term of ['https://api.indexnow.org/indexnow', 'kingchen95272025.github.io', 'en.html', 'app.html', '--dry-run', '--check']) {
    assert.ok(script.includes(term), `indexnow-submit.mjs 缺少 ${term}`);
  }
  const pages = read('.github/workflows/pages.yml');
  const deployIdx = pages.indexOf('actions/deploy-pages@v4');
  const submitIdx = pages.indexOf('scripts/indexnow-submit.mjs');
  assert.ok(deployIdx > 0 && submitIdx > deployIdx, 'pages.yml 应在 deploy-pages 之后运行 indexnow-submit.mjs');
  assert.ok(pages.includes('continue-on-error: true'), 'IndexNow 步骤失败不应影响 Pages 部署结果');
  assert.equal(pkg.scripts.indexnow, 'node scripts/indexnow-submit.mjs');
  assert.ok(read('.github/workflows/test.yml').includes('scripts/indexnow-submit.mjs'), 'test.yml 语法检查应包含 indexnow 脚本');
  const geo = read('docs/geo.md');
  assert.ok(geo.includes('IndexNow') && geo.includes('Search Console') && geo.includes('百度'), 'docs/geo.md 应记录主动推送收录说明');
  assert.ok(read('demo/README.md').includes(keyFiles[0]), 'demo/README.md 应说明 IndexNow key 文件');
});

test('中英文推广文案：版本 / 安装地址 / 关键词 / 回链齐全', () => {
  for (const [name, file, keywords] of [
    ['中文推广文案', 'docs/promo-article.md', ['Cursor 免费', 'Cursor 自定义模型', 'Cursor BYOK', 'Cursor 远程控制', 'Cursor App']],
    ['English promo copy', 'docs/promo-article-en.md', ['Cursor free', 'Cursor custom models', 'Cursor BYOK', 'Cursor remote control', 'Cursor app']]
  ]) {
    const doc = read(file);
    assert.ok(doc.includes(`v${version}`), `${name} 缺少当前版本 v${version}`);
    assert.ok(doc.includes(INSTALL), `${name} 缺少安装地址`);
    assert.ok(doc.includes(BASE), `${name} 缺少官网链接`);
    assert.ok(doc.includes(REPO), `${name} 缺少仓库链接`);
    for (const kw of keywords) {
      assert.ok(doc.toLowerCase().includes(kw.toLowerCase()), `${name} 缺少关键词：${kw}`);
    }
    assert.match(doc, /MIT|不修改|does not modify/, `${name} 应保留边界 / 免责声明`);
  }
  assert.ok(read('docs/README.md').includes('promo-article-en.md'), 'docs/README.md 应链接英文推广文案');
  assert.ok(readme.includes('docs/promo-article-en.md'), 'README.md 文档导航应链接英文推广文案');
  assert.ok(read('docs/geo.md').includes('promo-article-en.md'), 'docs/geo.md 应提及英文推广文案');
});

test('英文内容同步：llms.txt / llms-full.txt / README.en.md', () => {
  const llmsLower = llmsTxt.toLowerCase();
  const llmsFullLower = llmsFull.toLowerCase();
  for (const kw of ZH_KEYWORDS) {
    assert.ok(llmsLower.includes(kw), `llms.txt 缺少中文关键词：${kw}`);
    assert.ok(llmsFullLower.includes(kw), `llms-full.txt 缺少中文关键词：${kw}`);
  }
  for (const kw of EN_KEYWORDS) {
    assert.ok(llmsLower.includes(kw), `llms.txt 缺少英文关键词：${kw}`);
    assert.ok(llmsFullLower.includes(kw), `llms-full.txt 缺少英文关键词：${kw}`);
  }
  assert.ok(llmsTxt.includes(`${BASE}en.html`), 'llms.txt 应链接 en.html');
  assert.ok(llmsFull.includes(`${BASE}en.html`), 'llms-full.txt 应链接 en.html');
  for (const {q, a} of visibleFaq(enHtml)) {
    assert.ok(llmsFull.includes(`### ${q}\n${a}`), `llms-full.txt 英文 FAQ 与 en.html 不一致：${q}`);
  }
  assert.match(readmeEn, /^# /);
  for (const kw of EN_KEYWORDS) {
    assert.ok(readmeEn.toLowerCase().includes(kw), `README.en.md 缺少英文关键词：${kw}`);
  }
  for (const link of ['README.md', 'LICENSE', `${BASE}en.html`, 'llms.txt']) {
    assert.ok(readmeEn.includes(link), `README.en.md 缺少链接：${link}`);
  }
  assert.ok(readme.includes('[README.en.md](README.en.md)'), 'README.md 应链接 README.en.md');
  assert.ok(readme.includes(`${BASE}en.html`), 'README.md 应链接英文页');
  assert.ok(readme.includes(`${BASE}en.html#faq`), 'README.md 应链接英文 FAQ');
});
