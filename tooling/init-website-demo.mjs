import { readFile, writeFile, mkdir, lstat, rename, rm, chmod, rmdir, link } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { isDeepStrictEqual } from 'node:util';
import { examples } from '../apps/website/src/assets/demo-functions.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = ['hello', 'transform', 'validate'];
const marker = 'CloudFn website fixed demo v1';
const fingerprint = value => createHash('sha256').update(value).digest('hex');
export const demoFunctionNames = Object.freeze(Object.fromEntries(ids.map(id => [id, 'website-demo-' + id])));

function origin(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(label + ' 必须为 HTTP(S) 根地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error(label + ' 必须为不带凭据、路径、查询参数的 HTTP(S) origin。');
  return url.origin;
}
async function existingFile(filename) {
  const info = await lstat(filename).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) throw new Error('配置路径必须是小于 64 KiB 的普通文件。');
  return readFile(filename, 'utf8');
}
async function atomicPrivateWrite(filename, text, replace) {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temp = filename + '.tmp-' + randomUUID();
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
    if (replace) await rename(temp, filename);
    else await link(temp, filename); // Atomic, same-filesystem, and never overwrites an existing file.
  } finally { await rm(temp, { force: true }); }
}
function envValue(value) {
  // Generated values never contain newlines or a quote; JSON quoting keeps URLs intact.
  if (/[\r\n"\\]/.test(String(value))) throw new Error('环境配置值包含不允许的字符。');
  return JSON.stringify(String(value));
}

/** Publishes only the three authored demos; returns metadata, never the secret token. */
export async function initWebsiteDemo(options = {}) {
  const outputPath = path.resolve(options.keyFile || options.envFile || path.join(root, 'apps/website/deployment/.env'));
  await mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  const lock = outputPath + '.init-lock';
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('此输出路径的初始化正在进行；如前次进程异常退出，请确认无运行任务后移除 .init-lock 目录。');
    throw error;
  }
  try { return await initUnlocked(options); }
  finally { await rmdir(lock); }
}

async function initUnlocked(options) {
  const platformUrl = origin(options.platformUrl || process.env.CLOUDFN_PLATFORM_URL || 'http://127.0.0.1:3000', '平台地址');
  const publicOrigin = origin(options.publicOrigin || process.env.WEBSITE_PUBLIC_ORIGIN || 'http://localhost:8080', '官网地址');
  const tenantSlug = options.tenantSlug || process.env.CLOUDFN_DEMO_TENANT_SLUG || 'website-demo';
  if (!/^[a-z][a-z0-9-]{2,47}$/.test(tenantSlug) || tenantSlug.startsWith('personal-')) throw new Error('示例工作空间 slug 必须为 3–48 位小写字母、数字或短横线，不能以 personal- 开头。');
  const adminToken = options.adminToken || process.env.ADMIN_TOKEN || '';
  if (adminToken.length < 32 || adminToken.length > 4096 || /\s/.test(adminToken)) throw new Error('请通过 ADMIN_TOKEN 环境变量提供平台管理员凭据（32–4096 位，无空白）。');
  const keyDays = Number(options.keyDays ?? 90);
  if (!Number.isInteger(keyDays) || keyDays < 1 || keyDays > 365) throw new Error('--key-days 必须为 1–365 的整数。');
  const keyFileMode = Boolean(options.keyFile);
  const outputPath = path.resolve(options.keyFile || options.envFile || path.join(root, 'apps/website/deployment/.env'));
  const previous = await existingFile(outputPath);
  let oldMetadata;
  let savedKey;
  let previousEnv = {};
  try {
    if (previous !== null && keyFileMode) {
      const envelope = JSON.parse(previous);
      if (envelope.format !== 'cloudfn-website-demo-secret-v1') throw new Error();
      oldMetadata = envelope.metadata;
      savedKey = envelope.apiKey;
    } else if (previous !== null) {
      previousEnv = parseEnv(previous);
      const comment = previous.match(/^# cloudfn-website-demo-metadata=([A-Za-z0-9_-]+)$/m);
      if (!comment) throw new Error();
      oldMetadata = JSON.parse(Buffer.from(comment[1], 'base64url').toString('utf8'));
      savedKey = previousEnv.CLOUDFN_DEMO_API_KEY;
    }
    if (previous !== null && (!oldMetadata || typeof savedKey !== 'string' ||
        fingerprint(savedKey) !== oldMetadata.tokenFingerprint)) throw new Error();
  } catch { throw new Error('已有配置不是本初始化器生成的完整文件，或密钥与元数据不一致，未覆盖。请使用新的输出路径。'); }
  if (oldMetadata && (oldMetadata.format !== 'cloudfn-website-demo-v1' || oldMetadata.platformUrl !== platformUrl || oldMetadata.tenantSlug !== tenantSlug || oldMetadata.keyFileMode !== keyFileMode)) {
    throw new Error('已有输出文件属于不同平台、工作空间或输出模式，未覆盖；请使用新的 --env-file / --key-file 路径。');
  }
  if (oldMetadata && oldMetadata.publicOrigin !== publicOrigin && !options.rotateKey) {
    throw new Error('官网来源与现有配置不一致；请使用相同 --public-origin，或用 --rotate-key 更新本站配置。');
  }
  if (oldMetadata && !keyFileMode) {
    const required = { CLOUDFN_PLATFORM_URL: oldMetadata.platformUrl, CLOUDFN_DEMO_TENANT_SLUG: oldMetadata.tenantSlug,
      WEBSITE_PUBLIC_ORIGIN: oldMetadata.publicOrigin, ...Object.fromEntries(ids.map(id => ['CLOUDFN_DEMO_' + id.toUpperCase() + '_FUNCTION', demoFunctionNames[id]])) };
    if (Object.entries(required).some(([key, value]) => previousEnv[key] !== value) || previousEnv.CLOUDFN_DEMO_API_KEY_FILE) {
      throw new Error('已有 .env 的调用目标与初始化记录不一致，未修改。请恢复配套配置或使用新的输出路径。');
    }
  }
  const notify = options.log || (() => {});
  async function request(route, { method = 'GET', body, token = adminToken, expected = 200 } = {}) {
    const response = await fetch(platformUrl + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!(Array.isArray(expected) ? expected : [expected]).includes(response.status)) throw new Error('平台接口 ' + method + ' ' + route + ' 返回 HTTP ' + response.status + '，请核对身份权限及平台日志。');
    const data = await response.json();
    return { data, response };
  }
  const list = (await request('/api/tenants')).data;
  let tenant = list.tenants?.find(item => item.slug === tenantSlug);
  if (!tenant) {
    if (oldMetadata) throw new Error('原示例工作空间已不存在，未重新绑定旧密钥。');
    tenant = (await request('/api/tenants', { method: 'POST', expected: 201, body: { name: 'CloudFn 官网示例', slug: tenantSlug } })).data.tenant;
    notify('已创建专用示例工作空间：' + tenantSlug);
  }
  if (!tenant?.id || (oldMetadata && oldMetadata.tenantId !== tenant.id)) throw new Error('工作空间身份不匹配，未修改原配置。');
  const tenantRoot = '/api/tenants/' + encodeURIComponent(tenant.id);
  const existing = (await request(tenantRoot + '/functions')).data.functions;
  const functionIds = [];
  // Validate every collision before creating or publishing any function.
  for (const id of ids) {
    const fn = existing.find(item => item.name === demoFunctionNames[id]);
    if (fn && (fn.description !== marker + ':' + id || fn.draftCode !== examples[id].source)) {
      throw new Error('已有函数 ' + demoFunctionNames[id] + ' 不是这份初始化器的固定示例，未覆盖；请选择新的示例工作空间。');
    }
  }
  for (const id of ids) {
    let fn = existing.find(item => item.name === demoFunctionNames[id]);
    if (!fn) fn = (await request(tenantRoot + '/functions', { method: 'POST', expected: 201,
      body: { name: demoFunctionNames[id], description: marker + ':' + id, code: examples[id].source } })).data.function;
    const functionRoot = tenantRoot + '/functions/' + encodeURIComponent(fn.id);
    const detail = (await request(functionRoot)).data;
    if (detail.function.draftCode !== examples[id].source || detail.function.description !== marker + ':' + id) {
      throw new Error('函数草稿已被其他操作者更改：' + fn.name + '，未发布。');
    }
    const active = detail.versions.find(version => version.active);
    if (active && active.code !== examples[id].source) throw new Error('已有发布版本与固定示例不一致：' + fn.name + '，未改动。');
    if (!active) await request(functionRoot + '/publish', { method: 'POST', expected: 201, body: { expectedRevision: detail.function.revision, code: examples[id].source } });
    functionIds.push(fn.id);
    notify('已就绪：' + fn.name);
  }
  async function verifyKey(token) {
    for (const id of ids) {
      const expected = await examples[id].handler(examples[id].input);
      const result = await request('/t/' + encodeURIComponent(tenantSlug) + '/f/' + demoFunctionNames[id],
        { method: 'POST', token, body: examples[id].input.body, expected: expected.statusCode });
      if (!result.response.headers.get('x-cloudfn-invocation-id') || !isDeepStrictEqual(result.data, expected.body)) {
        throw new Error('实际函数结果与固定示例不符，未写入官网凭据。');
      }
    }
  }
  function configurationText(token, metadata) {
    if (keyFileMode) return JSON.stringify({ format: 'cloudfn-website-demo-secret-v1', apiKey: token, metadata }, null, 2) + '\n';
    const variables = { CLOUDFN_PLATFORM_URL: platformUrl, CLOUDFN_DEMO_TENANT_SLUG: tenantSlug, CLOUDFN_DEMO_API_KEY: token,
      ...Object.fromEntries(ids.map(id => ['CLOUDFN_DEMO_' + id.toUpperCase() + '_FUNCTION', demoFunctionNames[id]])),
      WEBSITE_PUBLIC_ORIGIN: publicOrigin, WEBSITE_HOST: previousEnv.WEBSITE_HOST || '127.0.0.1', WEBSITE_PORT: previousEnv.WEBSITE_PORT || '8080' };
    const retained = { ...previousEnv };
    delete retained.ADMIN_TOKEN;
    delete retained.CLOUDFN_DEMO_API_KEY_FILE;
    return '# Generated by pnpm demo:init; keep private. Never copy into dist.\n' +
      '# cloudfn-website-demo-metadata=' + Buffer.from(JSON.stringify(metadata)).toString('base64url') + '\n' +
      Object.entries({ ...retained, ...variables }).map(([name, value]) => name + '=' + envValue(value)).join('\n') + '\n';
  }
  async function finishRevocations(token, metadata) {
    const remaining = [];
    for (const keyId of metadata.pendingRevocationKeyIds || []) {
      if (keyId === metadata.keyId) continue;
      try { await request(tenantRoot + '/keys/' + encodeURIComponent(keyId), { method: 'DELETE', expected: [200, 404] }); }
      catch { remaining.push(keyId); }
    }
    if (remaining.length) notify('新配置已就绪，但旧密钥撤销暂未完成；重跑相同命令会继续处理。');
    const changed = !isDeepStrictEqual(metadata.pendingRevocationKeyIds || [], remaining);
    metadata.pendingRevocationKeyIds = remaining;
    if (changed) await atomicPrivateWrite(outputPath, configurationText(token, metadata), true);
  }
  if (previous !== null && !options.rotateKey) {
    if (!savedKey) throw new Error('现有配置缺少示例密钥，未覆盖。');
    const keys = (await request(tenantRoot + '/keys')).data.keys;
    const key = keys?.find(item => item.id === oldMetadata.keyId && !item.revokedAt);
    if (!key || !isDeepStrictEqual([...key.functionIds].sort(), [...functionIds].sort()) ||
        !isDeepStrictEqual(key.scopes, ['functions:invoke']) || !isDeepStrictEqual(key.environments, ['production']) || Date.parse(key.expiresAt) <= Date.now()) {
      throw new Error('已保存密钥的权限或有效期不再匹配，请运行相同命令并加 --rotate-key。');
    }
    await verifyKey(savedKey);
    await finishRevocations(savedKey, oldMetadata);
    await chmod(outputPath, 0o600);
    notify('已复用并验证现有受限密钥；到期：' + key.expiresAt);
    return { ...oldMetadata, outputPath, reused: true };
  }
  const created = (await request(tenantRoot + '/keys', { method: 'POST', expected: 201,
    body: { name: 'CloudFn website demo', functionIds, scopes: ['functions:invoke'], environments: ['production'], expiresInDays: keyDays } })).data;
  let saved = false;
  try {
    await verifyKey(created.token);
    const metadata = { format: 'cloudfn-website-demo-v1', platformUrl, publicOrigin, tenantId: tenant.id, tenantSlug,
      functionIds, functions: demoFunctionNames, keyId: created.key.id, expiresAt: created.key.expiresAt, keyFileMode,
      tokenFingerprint: fingerprint(created.token), pendingRevocationKeyIds: [...new Set([...(oldMetadata?.pendingRevocationKeyIds || []), ...(oldMetadata?.keyId ? [oldMetadata.keyId] : [])])] };
    // Secret and metadata commit atomically in one private file.
    await atomicPrivateWrite(outputPath, configurationText(created.token, metadata), previous !== null);
    saved = true;
    await finishRevocations(created.token, metadata);
    notify('已验证三个真实云函数，受限密钥已写入私有文件；到期：' + metadata.expiresAt);
    return { ...metadata, outputPath, reused: false };
  } catch (error) {
    if (!saved) await request(tenantRoot + '/keys/' + encodeURIComponent(created.key.id), { method: 'DELETE' }).catch(() => {});
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = { log: console.log };
    const flags = { '--platform-url': 'platformUrl', '--public-origin': 'publicOrigin', '--tenant-slug': 'tenantSlug', '--env-file': 'envFile', '--key-file': 'keyFile', '--key-days': 'keyDays' };
    for (let index = 2; index < process.argv.length; index++) {
      const flag = process.argv[index];
      if (flag === '--rotate-key') options.rotateKey = true;
      else if (flags[flag] && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) options[flags[flag]] = process.argv[++index];
      else if (flag === '--help') {
        console.log('ADMIN_TOKEN=<平台管理员凭据> pnpm demo:init [--platform-url URL] [--public-origin URL] [--tenant-slug website-demo] [--env-file PATH | --key-file PATH] [--key-days 90] [--rotate-key]\n默认连接 http://127.0.0.1:3000，官网来源 http://localhost:8080，输出 apps/website/deployment/.env。只创建三个固定函数与仅可调用它们的 production Key，不输出秘密。');
        process.exit(0);
      } else throw new Error('未知或缺值参数：' + flag + '；使用 --help 查看用法。');
    }
    if (options.envFile && options.keyFile) throw new Error('--env-file 与 --key-file 只能使用一项。');
    const result = await initWebsiteDemo(options);
    console.log('官网配置：' + result.outputPath);
    console.log('请重启官网服务以加载密钥；云端调用需要官网来源与 WEBSITE_PUBLIC_ORIGIN 一致。');
  } catch (error) {
    console.error('示例初始化未完成：' + error.message);
    process.exitCode = 1;
  }
}
