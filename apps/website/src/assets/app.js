import { examples } from './demo-functions.js';
import { invokeExample, parseEventInput, PlaygroundError } from './playground-client.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const toast = (message) => {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('visible');
  clearTimeout(toast.timeout);
  toast.timeout = setTimeout(() => element.classList.remove('visible'), 2800);
};

$('#year').textContent = new Date().getFullYear();
const menuButton = $('#menu-toggle');
const mobileNav = $('#mobile-nav');
function closeMenu() {
  mobileNav.hidden = true;
  menuButton.setAttribute('aria-expanded', 'false');
  menuButton.setAttribute('aria-label', '打开导航菜单');
}
menuButton.addEventListener('click', () => {
  const isOpen = menuButton.getAttribute('aria-expanded') === 'true';
  mobileNav.hidden = isOpen;
  menuButton.setAttribute('aria-expanded', String(!isOpen));
  menuButton.setAttribute('aria-label', isOpen ? '打开导航菜单' : '关闭导航菜单');
});
$$('a', mobileNav).forEach((link) => link.addEventListener('click', closeMenu));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !mobileNav.hidden) {
    closeMenu();
    menuButton.focus();
  }
});
document.addEventListener('click', (event) => {
  if (!mobileNav.hidden && !event.target.closest('.site-header')) closeMenu();
});
window.matchMedia('(min-width: 761px)').addEventListener('change', (event) => {
  if (event.matches) closeMenu();
});
$('#back-top').addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  $('.brand').focus({ preventScroll: true });
});

function activateTab(tabs, activeTab) {
  tabs.forEach((tab) => {
    const active = tab === activeTab;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
}
function addTabKeys(tabs) {
  tabs.forEach((tab, index) => {
    tab.addEventListener('keydown', (event) => {
      let next;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      tabs[next].click();
      tabs[next].focus();
    });
  });
}

const scenarios = {
  web: {
    label: '一个反馈表单的后端',
    source: '你的应用',
    icon: 'i-globe',
    name: 'feedback.submit',
    title: '提交反馈，让每条建议有处可存。',
    description: '校验表单字段，通过函数保存 JSON 记录，再向应用返回处理结果。适合反馈表单、个人设置等轻量业务。',
    tags: ['输入校验', 'JSON 存储', 'HTTP 调用']
  },
  team: {
    label: '一个团队配置管理工具',
    source: '团队工具',
    icon: 'i-users',
    name: 'settings.update',
    title: '把团队配置，整理成一个清晰的接口。',
    description: '在工作空间内管理成员与调用权限，通过受控存储读写业务配置。结合运行日志，查看每次函数执行的输入与结果。',
    tags: ['工作空间', '受限 API Key', '运行日志']
  },
  idea: {
    label: '一个个人收藏应用的原型',
    source: '你的原型',
    icon: 'i-spark',
    name: 'collection.save',
    title: '想法有了，就从一个小功能开始。',
    description: '用函数处理收藏条目、偏好设置等简单数据。先在测试环境验证逻辑，再发布为生产版本，逐步完善你的个人应用。',
    tags: ['快速调试', '测试环境', '版本回滚']
  }
};
const scenarioTabs = $$('.scenario-tab');
scenarioTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const data = scenarios[tab.dataset.scenario];
    activateTab(scenarioTabs, tab);
    $('#scenario-panel').setAttribute('aria-labelledby', tab.id);
    $('#scenario-label').textContent = data.label;
    $('#scenario-source').textContent = data.source;
    $('#scenario-source-icon use').setAttribute('href', '#' + data.icon);
    $('#scenario-function').textContent = data.name;
    $('#scenario-title').textContent = data.title;
    $('#scenario-description').textContent = data.description;
    $('#scenario-tags').replaceChildren(...data.tags.map((tag) => {
      const span = document.createElement('span');
      span.textContent = tag;
      return span;
    }));
  });
});
addTabKeys(scenarioTabs);

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function highlightSource(value) {
  const tokens = /(\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b(?:export|async|function|const|let|if|return|typeof|new|await|true|false|null)\b|\b\d+\b)/g;
  let result = '';
  let offset = 0;
  for (const match of value.matchAll(tokens)) {
    result += escapeHtml(value.slice(offset, match.index));
    const token = match[0];
    const cssClass = token.startsWith('//') ? 'syntax-comment' : (token[0] === "'" || token[0] === '"') ? 'syntax-string' : /^\d/.test(token) ? 'syntax-number' : 'syntax-keyword';
    result += '<span class="' + cssClass + '">' + escapeHtml(token) + '</span>';
    offset = match.index + token.length;
  }
  return result + escapeHtml(value.slice(offset));
}

let currentExample = 'hello';
let source = '';
let busy = false;
let activeController;
const exampleTabs = $$('.example-tab');
const inputElement = $('#example-input');
const outputElement = $('#example-output');
const outputStatus = $('#output-status');
const runButton = $('#run-example');
const modeSelect = $('#execution-mode');
const heroButton = $('#hero-run');
const heroInput = $('#hero-name');
const heroResult = $('#hero-result');
const heroStatus = $('#hero-status');

function sourceLabel(mode = modeSelect.value) {
  return mode === 'cloud' ? '云端' : '本地示例';
}
function setBusy(value) {
  busy = value;
  for (const element of [runButton, heroButton, heroInput, inputElement, modeSelect, $('#reset-example'), ...exampleTabs]) {
    element.disabled = value;
  }
}
function showInvocation(selector, result) {
  const element = $(selector);
  element.textContent = result?.source === 'cloud' && result.invocationId ? '调用 ID：' + result.invocationId : '';
  element.hidden = !element.textContent;
}
function resultStatus(result) {
  const suffix = result.statusCode === 200 ? ' OK' : result.statusCode === 422 ? ' 校验未通过' : result.statusCode >= 400 ? ' 请求错误' : '';
  return sourceLabel(result.source) + ' · ' + result.statusCode + suffix;
}
function errorText(error) {
  return error instanceof PlaygroundError && error.kind !== 'input'
    ? error.code + '：' + error.message
    : error instanceof Error ? error.message : '运行出现问题，请重试。';
}
function clearOutput() {
  inputElement.removeAttribute('aria-invalid');
  outputElement.textContent = modeSelect.value === 'cloud'
    ? '// 运行后，真实云函数的返回结果会显示在这里。'
    : '// 当前为本地示例，输入不会发送到服务器。';
  outputStatus.textContent = sourceLabel() + ' · 等待运行';
  outputStatus.className = 'output-status';
  showInvocation('#example-invocation');
}
function refreshMode() {
  const local = modeSelect.value === 'local';
  $('#hero-mode-hint').textContent = local
    ? '本地示例 · 在你的浏览器内执行，不调用线上服务'
    : '云端运行 · 调用已部署的 Hello World 云函数';
  $('#playground-mode-notice').textContent = local
    ? '本地模式只在浏览器执行下方固定代码，输入不会发送到服务器。切换“云端运行”即可调用已部署的函数。'
    : '云端运行会将 JSON 输入发送到已部署的固定示例函数。请使用示例数据；调用失败时会显示错误。';
  $('#run-example-label').textContent = local ? '运行本地示例' : '运行云函数';
  heroResult.textContent = local
    ? '// 当前为本地示例，点击运行查看结果。'
    : '// 点击运行，调用已部署的 Hello World 云函数。';
  heroStatus.textContent = sourceLabel() + ' · 等待运行';
  heroStatus.className = '';
  showInvocation('#hero-invocation');
  clearOutput();
}
function chooseExample(key) {
  if (busy || !Object.hasOwn(examples, key)) return;
  currentExample = key;
  const example = examples[key];
  source = example.source;
  $('#example-code').innerHTML = highlightSource(source);
  $('#example-filename').textContent = example.filename;
  $('#input-hint').textContent = example.hint;
  inputElement.value = JSON.stringify(example.input, null, 2);
  const activeTab = exampleTabs.find(tab => tab.dataset.example === key);
  activateTab(exampleTabs, activeTab);
  $('#example-panel').setAttribute('aria-labelledby', activeTab.id);
  clearOutput();
}
exampleTabs.forEach(tab => tab.addEventListener('click', () => chooseExample(tab.dataset.example)));
addTabKeys(exampleTabs);
modeSelect.addEventListener('change', refreshMode);
$('#reset-example').addEventListener('click', () => {
  chooseExample(currentExample);
  toast('示例输入已重置');
});
inputElement.addEventListener('input', () => {
  inputElement.removeAttribute('aria-invalid');
  outputStatus.textContent = sourceLabel() + ' · 输入已修改';
  outputStatus.className = 'output-status';
  showInvocation('#example-invocation');
});
inputElement.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    runButton.click();
  }
});

async function runExample() {
  if (busy) return;
  const mode = modeSelect.value;
  setBusy(true);
  activeController = new AbortController();
  runButton.setAttribute('aria-busy', 'true');
  outputStatus.textContent = sourceLabel(mode) + ' · 正在运行';
  outputStatus.className = 'output-status';
  showInvocation('#example-invocation');
  inputElement.removeAttribute('aria-invalid');
  try {
    const event = parseEventInput(inputElement.value);
    const result = await invokeExample(currentExample, event, { mode, signal: activeController.signal });
    outputElement.textContent = JSON.stringify(result.body, null, 2);
    outputStatus.textContent = resultStatus(result);
    outputStatus.className = 'output-status ' + (result.statusCode < 400 ? 'success' : 'error');
    showInvocation('#example-invocation', result);
  } catch (error) {
    const invalid = error instanceof PlaygroundError && error.kind === 'input';
    outputElement.textContent = errorText(error);
    outputStatus.textContent = invalid ? '输入错误' : sourceLabel(mode) + ' · 调用失败';
    outputStatus.className = 'output-status error';
    if (invalid) inputElement.setAttribute('aria-invalid', 'true');
  } finally {
    runButton.removeAttribute('aria-busy');
    activeController = undefined;
    setBusy(false);
  }
}
runButton.addEventListener('click', runExample);
$('#hero-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  const mode = modeSelect.value;
  setBusy(true);
  activeController = new AbortController();
  heroButton.setAttribute('aria-busy', 'true');
  heroStatus.textContent = sourceLabel(mode) + ' · 正在运行';
  heroStatus.className = '';
  showInvocation('#hero-invocation');
  try {
    const result = await invokeExample('hello', { body: { name: heroInput.value } }, { mode, signal: activeController.signal });
    heroResult.textContent = JSON.stringify(result.body, null, 2);
    heroStatus.textContent = resultStatus(result);
    heroStatus.className = result.statusCode < 400 ? 'success' : 'error';
    showInvocation('#hero-invocation', result);
  } catch (error) {
    heroResult.textContent = errorText(error);
    heroStatus.textContent = sourceLabel(mode) + ' · 调用失败';
    heroStatus.className = 'error';
  } finally {
    heroButton.removeAttribute('aria-busy');
    activeController = undefined;
    setBusy(false);
  }
});
window.addEventListener('pagehide', () => activeController?.abort());

async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(value); return; } catch {}
  }
  const temporary = document.createElement('textarea');
  temporary.value = value;
  temporary.setAttribute('readonly', '');
  temporary.className = 'copy-fallback';
  document.body.append(temporary);
  const previous = document.activeElement;
  temporary.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } finally { temporary.remove(); previous?.focus({ preventScroll: true }); }
  if (!copied) throw new Error('复制受浏览器限制，请手动选择代码复制。');
}
$('#copy-code').addEventListener('click', async () => {
  try {
    await copyText(source);
    toast('示例代码已复制');
  } catch (error) { toast(error.message); }
});
refreshMode();
chooseExample('hello');
