import { readFile, writeFile, readdir, lstat, cp, mkdtemp, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandAssetsDirectory } from '@cloudfn/brand';
import { articles } from '../src/assets/docs-data.js';
import { renderArticleBody } from '../src/assets/docs-render.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const pages = [
  { key: 'index', title: '首页', description: '' },
  { key: 'product', title: '产品能力', description: '了解 CloudFn Lite 的函数开发、工作空间、JSON 数据、文件管理与自托管能力。' },
  { key: 'docs', title: '使用文档', description: 'CloudFn Lite 函数协议、环境隔离、数据修订、文件上传流程和自托管入门。' },
  { key: 'about', title: '关于与联系', description: '了解 CloudFn Lite 项目、网站主办者和公开联系渠道。' },
  { key: 'privacy', title: '隐私说明', description: '本站页面、云函数示例输入、服务器请求信息和邮件联系等信息处理说明。' },
  { key: '404', title: '页面未找到', description: '页面不存在，请返回 CloudFn Lite 首页。' }
];

export function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, function (character) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
  });
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(name + ' 必须为 JSON 对象。');
  }
  return value;
}
function text(value, name, maximum = 200) {
  if (typeof value !== 'string') throw new Error(name + ' 必须为字符串；未取得的信息请使用空字符串。');
  const cleaned = value.trim();
  if (cleaned.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cleaned)) {
    throw new Error(name + ' 太长或包含无效控制字符。');
  }
  return cleaned;
}
function validUrl(value, name, allowedHosts) {
  let url;
  try { url = new URL(value); } catch { throw new Error(name + ' 必须为完整 HTTPS 地址。'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error(name + ' 必须使用无凭据、标准端口的 HTTPS 地址。');
  }
  if (allowedHosts && !allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new Error(name + ' 必须使用官方备案查询域名。');
  }
  return url;
}
function placeholder(value) {
  const candidate = value.trim();
  return /^(?:请填写|请替换|待填写|待补充|尚未填写|尚未配置)/.test(candidate) ||
    /^(?:未配置|未填写|示例|测试|example|placeholder|your[-_ ]?(?:domain|name|email)|x{4,}|0{8,})$/i.test(candidate) ||
    /(?:^|[@.])example\.(?:com|net|org|test)$/i.test(candidate) ||
    /^(?:www\.)?your[-_]?domain\.(?:com|cn|net|org)$/i.test(candidate) ||
    /^[\u4e00-\u9fff\s-]*(?:x{4,}|0{8,})[\u4e00-\u9fff\s-]*$/i.test(candidate);
}
function realField(value, name) {
  if (value && placeholder(value)) throw new Error(name + ' 不能使用占位或测试信息。');
}
function render(template, values, filename) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, function (_, token) {
    if (!Object.hasOwn(values, token)) throw new Error(filename + ' 含未知模板字段：' + token);
    return values[token];
  });
}
async function ensureRegularTree(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw new Error('静态资源不允许符号链接：' + item.name);
    if (item.isDirectory()) await ensureRegularTree(path.join(directory, item.name));
    else if (!item.isFile()) throw new Error('无法复制此资源类型：' + item.name);
  }
}

export async function loadConfig(configFile = path.join(root, 'site.config.json'), strict = false) {
  let raw;
  try { raw = JSON.parse(await readFile(configFile, 'utf8')); }
  catch (error) { throw new Error('无法读取有效配置 ' + configFile + '：' + error.message); }
  object(raw, '配置');
  const siteInput = object(raw.site, 'site');
  const platformInput = object(raw.platform, 'platform');
  const operatorInput = object(raw.operator, 'operator');
  const filingInput = object(raw.filing, 'filing');
  const icpInput = object(filingInput.icp, 'filing.icp');
  const policeInput = object(filingInput.police, 'filing.police');
  const config = {
    site: {
      name: text(siteInput.name, 'site.name', 80),
      title: text(siteInput.title, 'site.title', 120),
      description: text(siteInput.description, 'site.description', 300),
      url: text(siteInput.url, 'site.url', 500),
      updatedAt: text(siteInput.updatedAt, 'site.updatedAt', 10)
    },
    platform: {
      consoleUrl: text(platformInput.consoleUrl, 'platform.consoleUrl', 500)
    },
    operator: {
      name: text(operatorInput.name, 'operator.name', 120),
      email: text(operatorInput.email, 'operator.email', 254),
      phone: text(operatorInput.phone, 'operator.phone', 50),
      region: text(operatorInput.region, 'operator.region', 160)
    },
    filing: {
      icp: { number: text(icpInput.number, 'filing.icp.number', 80), url: text(icpInput.url, 'filing.icp.url', 1000) },
      police: {
        number: text(policeInput.number, 'filing.police.number', 100),
        url: text(policeInput.url, 'filing.police.url', 1500),
        icon: text(policeInput.icon, 'filing.police.icon', 200)
      }
    }
  };
  if (!config.site.name || !config.site.title || !config.site.description) {
    throw new Error('site.name、site.title 和 site.description 不能为空。');
  }
  const consoleURL = validUrl(config.platform.consoleUrl, 'platform.consoleUrl');
  if (consoleURL.pathname !== '/' || consoleURL.search || consoleURL.hash) {
    throw new Error('platform.consoleUrl 应为控制台的 HTTPS 根地址，不包含路径、参数或锚点。');
  }
  config.platform.consoleUrl = consoleURL.origin;
  const date = config.site.updatedAt;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + 'T00:00:00Z')) ||
      new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
    throw new Error('site.updatedAt 必须是真实的 YYYY-MM-DD 日期。');
  }
  if (config.site.url) {
    const url = validUrl(config.site.url, 'site.url');
    if (url.pathname !== '/' || url.search || url.hash) throw new Error('site.url 应填写域名根地址，不包含路径、参数或锚点。');
    if (url.hostname === 'localhost' || !url.hostname.includes('.') || url.hostname.endsWith('.local')) {
      throw new Error('site.url 应填写实际备案域名。');
    }
    realField(url.hostname, 'site.url');
    config.site.url = url.origin;
  }
  realField(config.site.name, 'site.name');
  realField(config.operator.name, 'operator.name');
  if (config.operator.email && !/^[A-Z0-9.!$%*+_=^-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}$/i.test(config.operator.email)) {
    throw new Error('operator.email 应为单个有效公开邮箱地址，不能包含查询参数或邮件正文。');
  }
  realField(config.operator.email, 'operator.email');
  if (config.operator.phone && /[\r\n<>]/.test(config.operator.phone)) throw new Error('operator.phone 含无效字符。');
  if (config.filing.icp.url) validUrl(config.filing.icp.url, 'filing.icp.url', ['beian.miit.gov.cn']);
  if (config.filing.icp.number) {
    realField(config.filing.icp.number, 'filing.icp.number');
    if (!config.filing.icp.url) throw new Error('填写 ICP 备案号后必须填写其官方查询地址。');
  }
  const police = config.filing.police;
  if (police.number || police.url || police.icon) {
    if (!police.number || !police.url || !police.icon) {
      throw new Error('公安备案号、官方记录查询地址和官方图标必须同时填写；未取得时请全部留空。');
    }
    realField(police.number, 'filing.police.number');
    validUrl(police.url, 'filing.police.url', ['beian.mps.gov.cn', 'beian.gov.cn', 'www.beian.gov.cn']);
    if (!/^assets\/beian\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|svg|webp|gif)$/i.test(police.icon) ||
        police.icon.includes('..')) {
      throw new Error('公安图标请置于 src/assets/beian/，并填写 assets/beian/文件名.png 等安全相对路径。');
    }
    const file = path.join(root, 'src', police.icon);
    const stat = await lstat(file).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new Error('找不到官方公安备案图标：' + file);
  }
  const missing = [];
  if (!config.site.url) missing.push('site.url（真实网站 HTTPS 域名）');
  if (!config.operator.name) missing.push('operator.name（真实主办者名称）');
  if (!config.operator.email) missing.push('operator.email（公开联系邮箱）');
  if (strict && missing.length) throw new Error('正式构建尚缺：' + missing.join('、') + '。请先补齐 site.config.json。');
  return { config, missing };
}

function makeTokens(config, page) {
  const owner = config.operator.name || '主办者信息待补充';
  const email = config.operator.email;
  const contact = email
    ? '<a href="mailto:' + encodeURIComponent(email) + '">' + escapeHTML(email) + '</a>'
    : '<span class="information-pending">联系邮箱待补充</span>';
  const operatorFields = [
    ['网站名称', escapeHTML(config.site.name)],
    ['网站域名', config.site.url
      ? '<a href="' + escapeHTML(config.site.url + '/') + '">' + escapeHTML(new URL(config.site.url).hostname) + '</a>'
      : '网站域名待补充'],
    ['网站主办者', escapeHTML(owner)],
    ['公开联系邮箱', contact]
  ];
  if (config.operator.phone) operatorFields.push(['公开联系电话', escapeHTML(config.operator.phone)]);
  if (config.operator.region) operatorFields.push(['公开联系地区', escapeHTML(config.operator.region)]);
  const details = '<dl class="operator-details">' + operatorFields.map(function ([label, value]) {
    return '<div><dt>' + escapeHTML(label) + '</dt><dd>' + value + '</dd></div>';
  }).join('') + '</dl>';
  const nav = pages.filter(function (item) { return ['index', 'product', 'docs', 'about'].includes(item.key); })
    .map(function (item) {
      const label = { index: '首页', product: '产品能力', docs: '使用文档', about: '关于我们' }[item.key];
      return '<a href="/' + item.key + '.html"' + (item.key === page.key ? ' aria-current="page"' : '') + '>' + label + '</a>';
    }).join('');
  const filing = [];
  if (config.filing.icp.number) filing.push('<a class="filing-link icp-filing" href="' +
    escapeHTML(config.filing.icp.url) + '" target="_blank" rel="noopener noreferrer">' +
    escapeHTML(config.filing.icp.number) + '</a>');
  if (config.filing.police.number) filing.push('<a class="filing-link police-filing" href="' +
    escapeHTML(config.filing.police.url) + '" target="_blank" rel="noopener noreferrer"><img class="police-badge" src="/' +
    escapeHTML(config.filing.police.icon) + '" width="20" height="20" alt="公安备案标识"><span>' +
    escapeHTML(config.filing.police.number) + '</span></a>');
  return {
    SITE_NAME: escapeHTML(config.site.name),
    PAGE_TITLE: escapeHTML(page.key === 'index' ? config.site.title : page.title + ' · ' + config.site.name),
    PAGE_DESCRIPTION: escapeHTML(page.description || config.site.description),
    PAGE_KEY: escapeHTML(page.key),
    PAGE_URL: config.site.url ? escapeHTML(config.site.url + '/' + page.key + '.html') : '',
    CONSOLE_URL: escapeHTML(config.platform.consoleUrl),
    DOCS_QUICKSTART: '',
    CANONICAL: page.key === '404'
      ? '<meta name="robots" content="noindex, nofollow">'
      : (config.site.url ? '<link rel="canonical" href="' + escapeHTML(config.site.url + '/' + page.key + '.html') + '">' : ''),
    PAGE_CONTENT: '',
    NAV_LINKS: nav,
    FILING_LINKS: filing.join('\n'),
    OWNER_NAME: escapeHTML(owner),
    CONTACT_LINK: contact,
    OPERATOR_DETAILS: details,
    COPYRIGHT_HOLDER: escapeHTML(config.operator.name || config.site.name),
    UPDATED_AT: escapeHTML(config.site.updatedAt),
    YEAR: escapeHTML(config.site.updatedAt.slice(0, 4))
  };
}

export async function build({ configFile, strict = false, validateOnly = false } = {}) {
  const { config, missing } = await loadConfig(configFile, strict);
  for (const item of missing) console.warn('待补充：' + item);
  if (missing.length) console.warn('当前仅生成预览内容；正式发布前请执行 pnpm --filter @cloudfn/website release。');
  if (validateOnly) {
    console.log('配置校验完成。' + (missing.length ? '仍有待填写字段。' : '公开主体信息已填写；备案号仍须自行核实。'));
    return;
  }
  const layout = await readFile(path.join(root, 'src/layout.html'), 'utf8');
  if (!layout.includes('{{PAGE_CONTENT}}')) throw new Error('layout.html 缺少 PAGE_CONTENT 模板入口。');
  const rendered = [];
  for (const page of pages) {
    const filename = page.key + '.html';
    const fragment = await readFile(path.join(root, 'src/pages', filename), 'utf8');
    const tokens = makeTokens(config, page);
    tokens.DOCS_QUICKSTART = render(renderArticleBody(articles[0]), tokens, 'docs-data.js');
    tokens.PAGE_CONTENT = render(fragment, tokens, filename);
    const html = /^\s*<!doctype\s+html/i.test(fragment)
      ? tokens.PAGE_CONTENT : render(layout, tokens, 'layout.html');
    if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error(filename + ' 尚有未替换的模板字段。');
    rendered.push([filename, html]);
  }
  const assets = path.join(root, 'src/assets');
  await ensureRegularTree(assets);
  if (await lstat(path.join(assets, 'brand')).catch(() => null)) {
    throw new Error('品牌资源由 @cloudfn/brand 提供；请勿在 src/assets/brand 维护第二份作者源。');
  }
  await ensureRegularTree(brandAssetsDirectory);
  const target = path.join(root, 'dist');
  const previous = await lstat(target).catch(() => null);
  if (previous && (!previous.isDirectory() || previous.isSymbolicLink())) {
    throw new Error('dist 必须是本项目的普通生成目录，不能是文件或符号链接。');
  }
  const staging = await mkdtemp(path.join(root, '.cloudfn-build-'));
  try {
    await cp(assets, path.join(staging, 'assets'), { recursive: true });
    await cp(brandAssetsDirectory, path.join(staging, 'assets/brand'), { recursive: true });
    // Only a normalized URL origin is inserted into authored JS string literals.
    // It cannot contain quotes, query parameters, credentials or script markup.
    const docsDataPath = path.join(staging, 'assets/docs-data.js');
    const docsData = await readFile(docsDataPath, 'utf8');
    await writeFile(docsDataPath, render(docsData, { CONSOLE_URL: config.platform.consoleUrl }, 'docs-data.js'), 'utf8');
    for (const [name, html] of rendered) await writeFile(path.join(staging, name), html, 'utf8');
    let robots = 'User-agent: *\nAllow: /\n';
    if (config.site.url) {
      const sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        pages.filter(function (page) { return page.key !== '404'; }).map(function (page) {
          return '  <url><loc>' + escapeHTML(config.site.url + '/' + page.key + '.html') +
            '</loc><lastmod>' + config.site.updatedAt + '</lastmod></url>';
        }).join('\n') + '\n</urlset>\n';
      await writeFile(path.join(staging, 'sitemap.xml'), sitemap, 'utf8');
      robots += 'Sitemap: ' + config.site.url + '/sitemap.xml\n';
    }
    await writeFile(path.join(staging, 'robots.txt'), robots, 'utf8');
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    console.log('已生成 dist/：第一版交互官网、预渲染文档首页、4 个信息页面、本地资源、robots.txt' + (config.site.url ? ' 与 sitemap.xml' : '') + '。');
    console.log('主体、入门文档和页脚已写入 HTML；函数调用、文档切换和搜索需要 JavaScript，云端运行还需要官网 gateway。');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  try {
    for (let index = 2; index < process.argv.length; index++) {
      const argument = process.argv[index];
      if (argument === '--strict') options.strict = true;
      else if (argument === '--validate-only') options.validateOnly = true;
      else if (argument === '--config' && process.argv[index + 1]) options.configFile = path.resolve(process.argv[++index]);
      else throw new Error('未知参数：' + argument + '。支持 --strict、--validate-only、--config 路径。');
    }
    await build(options);
  } catch (error) {
    console.error('构建未完成：' + error.message);
    process.exitCode = 1;
  }
}

