import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, root, pages } from './build.mjs';
import { brandFiles, brandAsset } from '@cloudfn/brand';

const output = path.join(root, 'dist');
const errors = [];
function fail(message) { errors.push(message); }
function decodeHTML(value) {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#39|#x[0-9a-f]+|#\d+);/gi, function (entity) {
    const basic = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&#39;': "'" };
    if (basic[entity.toLowerCase()]) return basic[entity.toLowerCase()];
    const value = entity.slice(2, -1);
    return String.fromCodePoint(value[0].toLowerCase() === 'x' ? parseInt(value.slice(1), 16) : Number(value));
  });
}
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) fail('发布资源不能包含符号链接：' + filename);
    else if (entry.isDirectory()) result.push(...await files(filename));
    else if (entry.isFile()) result.push(filename);
  }
  return result;
}
function attributes(tag) {
  const values = {};
  for (const match of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    values[match[1].toLowerCase()] = decodeHTML(match[2] ?? match[3]);
  }
  return values;
}
async function main() {
  const { config, missing } = await loadConfig();
  const origin = config.site.url || 'https://preview.invalid';
  const sourceFiles = await files(output);
  const allFiles = new Set(sourceFiles.map(function (file) { return '/' + path.relative(output, file).split(path.sep).join('/'); }));
  for (const filename of brandFiles) {
    const generated = await readFile(path.join(output, 'assets/brand', filename)).catch(() => null);
    if (!generated || !generated.equals(await readFile(brandAsset(filename)))) {
      fail('品牌资源缺失或与 @cloudfn/brand 不一致：' + filename);
    }
  }
  const ids = new Map();
  const htmlFiles = new Map();
  for (const page of pages) {
    const filename = '/' + page.key + '.html';
    const contents = await readFile(path.join(output, page.key + '.html'), 'utf8').catch(() => null);
    if (contents === null) { fail('缺少页面：' + filename); continue; }
    htmlFiles.set(filename, contents);
    const idList = [...contents.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map(function (match) { return match[1]; });
    if (new Set(idList).size !== idList.length) fail(filename + ' 有重复 HTML id。');
    ids.set(filename, new Set(idList));
    if (!/<main\b[^>]*>[\s\S]+?<\/main>/i.test(contents) || !/<h1\b/i.test(contents)) fail(filename + ' 缺少静态主体或 H1。');
    if (!/<footer\b/i.test(contents) || !contents.includes('主办者：')) fail(filename + ' 缺少静态主办者页脚。');
    if (/\{\{[A-Z_]+\}\}/.test(contents)) fail(filename + ' 仍有未替换模板字段。');
    if (/\son[a-z]+\s*=/i.test(contents) || /\sstyle\s*=/i.test(contents) || /<style\b/i.test(contents)) fail(filename + ' 存在内联事件或样式，与默认 CSP 不兼容。');
    if (/<form\b/i.test(contents)) fail(filename + ' 不应添加信息收集表单。');
    if (/chatgpt\.site|oai-authenticated|\/api\/tenants/i.test(contents.replace(/<pre[\s\S]*?<\/pre>/gi, ''))) fail(filename + ' 残留原托管入口或后台接口。');
    for (const script of contents.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = attributes(script[1]);
      if (!attrs.src || script[2].trim()) fail(filename + ' 存在内联脚本。');
    }
    if (!config.filing.icp.number && /class="[^"]*\bicp-filing\b/.test(contents)) fail(filename + ' 显示了尚未配置的 ICP 备案信息。');
    if (!config.filing.police.number && /class="[^"]*\bpolice-filing\b/.test(contents)) fail(filename + ' 显示了尚未配置的公安备案信息。');
  }
  async function checkReference(value, from, resource = false) {
    if (!value || /^(mailto:|tel:)/i.test(value)) return;
    if (/^(?:javascript:|vbscript:|data:)/i.test(value)) { fail(from + ' 含不允许的链接：' + value); return; }
    let target;
    try { target = new URL(value, origin + from); } catch { fail(from + ' 含无效链接：' + value); return; }
    if (target.origin !== origin) {
      if (resource) fail(from + ' 引用了外部运行资源：' + value);
      return;
    }
    let pathname;
    try { pathname = decodeURIComponent(target.pathname); } catch { fail(from + ' URL 编码无效：' + value); return; }
    if (pathname.endsWith('/')) pathname += 'index.html';
    if (!allFiles.has(pathname)) { fail(from + ' 链接或资源不存在：' + value); return; }
    if (target.hash && ids.has(pathname)) {
      let anchor;
      try { anchor = decodeURIComponent(target.hash.slice(1)); } catch { fail(from + ' 锚点编码无效：' + value); return; }
      if (!ids.get(pathname).has(anchor)) fail(from + ' 锚点不存在：' + value);
    }
  }
  for (const [filename, contents] of htmlFiles) {
    for (const match of contents.matchAll(/<(a|img|script|link|source|iframe|video|audio|use)\b[^>]*>/gi)) {
      const name = match[1].toLowerCase();
      const attrs = attributes(match[0]);
      if (attrs.href) await checkReference(attrs.href, filename, name === 'link' && /stylesheet|icon/i.test(attrs.rel || ''));
      if (attrs.src) await checkReference(attrs.src, filename, true);
      if (attrs.srcset) fail(filename + ' srcset 需补充逐项资源校验后再启用。');
      if (name === 'iframe') fail(filename + ' 不应嵌入第三方或后台页面。');
      if (name === 'a' && attrs.target === '_blank' && !/\bnoopener\b/.test(attrs.rel || '')) fail(filename + ' 新窗口链接缺少 noopener。');
    }
  }
  for (const filename of sourceFiles) {
    const relative = '/' + path.relative(output, filename).split(path.sep).join('/');
    if (filename.endsWith('.css')) {
      const css = await readFile(filename, 'utf8');
      for (const match of css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)) await checkReference(match[2], relative, true);
      if (/@import/i.test(css)) fail(relative + ' 存在 CSS @import，请将样式保留为本地完整文件。');
    }
    if (filename.endsWith('.js') || filename.endsWith('.mjs')) {
      const result = spawnSync(process.execPath, ['--check', filename], { encoding: 'utf8' });
      if (result.status !== 0) fail(relative + ' JavaScript 语法错误：' + (result.stderr || result.stdout));
      const js = await readFile(filename, 'utf8');
      if (/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(|\blocalStorage\b|\bsessionStorage\b|\bdocument\.cookie\b|\beval\s*\(|\bnew\s+Function\s*\(/.test(js)) {
        fail(relative + ' 含网络请求、跟踪存储或动态代码执行，请确认与静态站点范围一致。');
      }
    }
  }
  if (!allFiles.has('/robots.txt')) fail('缺少 robots.txt。');
  if (config.site.url && !allFiles.has('/sitemap.xml')) fail('已配置域名但缺少 sitemap.xml。');
  if (config.site.url && allFiles.has('/sitemap.xml')) {
    const sitemap = await readFile(path.join(output, 'sitemap.xml'), 'utf8');
    for (const match of sitemap.matchAll(/<loc>(.*?)<\/loc>/g)) await checkReference(decodeHTML(match[1]), '/sitemap.xml');
    if (sitemap.includes('/404.html')) fail('404 页面不应加入 sitemap。');
  }
  if (errors.length) throw new Error(errors.join('\n'));
  for (const field of missing) console.warn('待补充：' + field);
  console.log('静态检查通过：' + htmlFiles.size + ' 个页面、内部链接与锚点、本地资源、JavaScript 语法和备案空值行为。');
  if (missing.length) console.log('结构检查不代表正式资料已齐全；补齐配置后执行 pnpm --filter @cloudfn/website release。');
}
main().catch(function (error) {
  console.error('检查未通过：' + error.message);
  process.exitCode = 1;
});

