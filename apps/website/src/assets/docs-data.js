// Authored documentation data shared by the static build and browser.
export const articles = [
  {
    "id": "quickstart",
    "icon": "⌘",
    "title": "快速开始",
    "description": "从第一个 JavaScript 函数开始，完成编写、调试、发布与调用。",
    "sections": [
      {
        "id": "create",
        "title": "创建你的第一个函数",
        "body": "<p>打开 <a href=\"{{CONSOLE_URL}}\" target=\"_blank\" rel=\"noopener noreferrer\">CloudFn Lite 控制台</a>，完成登录并选择工作空间。在函数列表中创建名为 <code>hello</code> 的函数，选择 Hello World 模板，也可以粘贴下面的代码。</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>export async function handler(event, context) {\n  const name = event.query?.name ?? event.body?.name ?? &quot;World&quot;;\n  context.log.info(&quot;收到请求&quot;, { name });\n\n  return {\n    statusCode: 200,\n    body: { message: `Hello, ${name}!` },\n  };\n}</code></pre></div><div class=\"doc-callout\"><strong>函数入口</strong><p>使用命名导出的 <code>handler(event, context)</code>。普通 JSON 返回值默认对应 HTTP 200，也可以用 <code>{ statusCode, body }</code> 指定状态与正文。</p></div>"
      },
      {
        "id": "debug",
        "title": "先在测试环境调试",
        "body": "<p>在调试面板填写事件并运行。下面的输入会得到 <code>Hello, Alice!</code>。</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>json</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>{\n  &quot;method&quot;: &quot;POST&quot;,\n  &quot;query&quot;: {},\n  &quot;body&quot;: { &quot;name&quot;: &quot;Alice&quot; }\n}</code></pre></div><p>调试执行当前编辑内容，使用 <code>test</code> 数据环境。保存草稿或调试都不会切换已经在线的代码。</p>"
      },
      {
        "id": "publish",
        "title": "发布一个可调用的版本",
        "body": "<p>由工作空间 Owner 或 Admin 发布函数。发布会生成不可变版本，生产调用始终读取当前发布版本。</p><p>团队空间入口是 <code>/t/工作空间标识/f/函数名</code>。为服务端程序创建具有 <code>functions:invoke</code> 范围、允许目标函数与 production 环境的 API Key，再发起请求。</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>curl --fail-with-body \\\n  -H &quot;Authorization: Bearer $CLOUDFN_API_KEY&quot; \\\n  -H &quot;Content-Type: application/json&quot; \\\n  -d &#x27;{&quot;name&quot;:&quot;Alice&quot;}&#x27; \\\n  &quot;http://localhost:3000/t/your-workspace/f/hello&quot;</code></pre></div><div class=\"doc-callout neutral\"><strong>替换为你的服务配置</strong><p>此命令面向已启动的自托管服务。请将 <code>your-workspace</code> 换成真实工作空间标识，并在服务端环境设置 <code>CLOUDFN_API_KEY</code>。托管服务还需满足平台访问与身份要求。</p></div>"
      },
      {
        "id": "observe",
        "title": "查看结果，继续迭代",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>json</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>{ &quot;message&quot;: &quot;Hello, Alice!&quot; }</code></pre></div><p>在控制台查看本次调用的输入、输出、执行日志与时长。响应头中的 <code>x-cloudfn-invocation-id</code> 可用于关联执行记录，<code>x-cloudfn-version</code> 标识本次版本。</p><p>需要恢复代码时，可以回滚到已有版本。回滚不会覆盖当前草稿，也不会恢复或清空已写入的业务数据。</p><p>接下来，阅读 <a data-article=\"storage\" href=\"/docs.html?article=storage\">数据存储</a> 或 <a data-article=\"files\" href=\"/docs.html?article=files\">文件上传</a>，把函数接入你的应用流程。</p>"
      },
      {
        "id": "website-demo",
        "title": "在官网调用真实云函数",
        "body": "<p>官网首屏与在线示例默认使用<strong>云端运行</strong>：将 JSON 输入提交至本站的 <code>/api/playground/hello</code>、<code>/api/playground/transform</code> 或 <code>/api/playground/validate</code>，由服务端调用已经发布的生产函数。成功响应显示云端标识、实际函数状态与平台调用 ID，可在控制台核对运行日志。</p><p>示例只接收 <code>body</code> 与 <code>query</code>。<code>body</code> 作为函数 HTTP 请求体，<code>query</code> 转成查询参数；查询值仅支持字符串、有限数字和布尔值。包括 event 封装的请求上限为 16 KiB。页面展示的函数源码不可在线编辑，也不会接收任意代码执行。</p><p>默认发布的函数名称为 <code>website-demo-hello</code>、<code>website-demo-transform</code> 和 <code>website-demo-validate</code>。部署者可在工作区根目录运行 <code>pnpm demo:init</code>，使用 <code>ADMIN_TOKEN</code> 初始化这些固定函数及专用调用凭据。</p><p>网关从服务端读取 <code>CLOUDFN_PLATFORM_URL</code>、<code>CLOUDFN_DEMO_TENANT_SLUG</code>、<code>CLOUDFN_DEMO_API_KEY</code>（或 <code>CLOUDFN_DEMO_API_KEY_FILE</code>），以及三个 <code>CLOUDFN_DEMO_*_FUNCTION</code> 名称；<code>WEBSITE_PUBLIC_ORIGIN</code> 设置官网实际来源。API Key 仅允许生产环境的 <code>functions:invoke</code>，且范围限定为这三个函数，不发送到浏览器。</p><div class=\"doc-callout neutral\"><strong>清晰区分运行方式</strong><p>如果云端网关未配置、超时或调用失败，页面会显示错误，不会改用本地结果冒充成功。可主动切换到“本地示例”：该模式在浏览器内运行同一组固定代码，输入不会发往服务器，并明确显示本地标识。编写和运行自己的云函数请<a href=\"{{CONSOLE_URL}}\" target=\"_blank\" rel=\"noopener noreferrer\">进入控制台</a>。</p></div>"
      }
    ],
    "sources": "apps/platform/README.md · 函数协议、本地运行、从程序调用函数；docs/platform/tenancy-v0.6.md"
  },
  {
    "id": "functions",
    "icon": "ƒ",
    "title": "函数协议",
    "description": "掌握 event 与 context 的边界，写出可调试、可发布的轻量业务函数。",
    "sections": [
      {
        "id": "handler",
        "title": "handler 函数",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>export async function handler(event, context) {\n  const name = event.query?.name ?? event.body?.name ?? &quot;World&quot;;\n  context.log.info(&quot;收到请求&quot;, { name });\n\n  return {\n    statusCode: 200,\n    body: { message: `Hello, ${name}!` },\n  };\n}</code></pre></div><p>支持在本次调用内完成的 async / Promise 计算。每次执行创建独立的 QuickJS Runtime / Context；跨调用的数据需要显式写入 <code>context.storage</code>。</p>"
      },
      {
        "id": "event",
        "title": "请求事件 event",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>json</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>{\n  &quot;type&quot;: &quot;http&quot;,\n  &quot;method&quot;: &quot;POST&quot;,\n  &quot;path&quot;: &quot;/t/my-workspace/f/hello&quot;,\n  &quot;query&quot;: {},\n  &quot;headers&quot;: { &quot;content-type&quot;: &quot;application/json&quot; },\n  &quot;body&quot;: { &quot;name&quot;: &quot;Alice&quot; }\n}</code></pre></div><div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">字段</th><th scope=\"col\">含义</th></tr></thead><tbody><tr><td><code>type</code></td><td>HTTP 入口的事件类型为 <code>http</code>。</td></tr><tr><td><code>method</code></td><td>请求方法，如 GET 或 POST。</td></tr><tr><td><code>path</code></td><td>当前函数调用路径。</td></tr><tr><td><code>query</code></td><td>解析后的查询参数。</td></tr><tr><td><code>headers</code></td><td>受控的非敏感 HTTP 头。</td></tr><tr><td><code>body</code></td><td>解析后的 JSON 请求正文。</td></tr></tbody></table></div><p>管理员令牌、Cookie、平台身份头、数据库对象和对象存储凭据不会注入 event。请求里的 tenant、owner 或 environment 字段不能改变访问权限。</p>"
      },
      {
        "id": "context",
        "title": "运行上下文 context",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">能力</th><th scope=\"col\">用途</th></tr></thead><tbody><tr><td><code>context.environment</code></td><td>读取本次 <code>test</code> 或 <code>production</code> 环境。</td></tr><tr><td><code>context.log</code></td><td>使用 info、warn、error 等日志方法记录本次执行信息。</td></tr><tr><td><code>context.storage</code></td><td>异步读取、写入、删除和列出 JSON 业务记录。</td></tr><tr><td><code>context.files</code></td><td>查询文件元数据，创建、检查或取消上传会话。</td></tr></tbody></table></div><p><code>console.log/info/warn/error</code> 也会进入同一次调用日志。context 同时包含本次调用身份、函数名和版本信息。</p>"
      },
      {
        "id": "response",
        "title": "返回结果与状态",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>export async function handler(event) {\n  const email = event.body?.email;\n  if (typeof email !== &quot;string&quot; || !email.includes(&quot;@&quot;)) {\n    return { statusCode: 400, body: { error: &quot;请提供有效邮箱&quot; } };\n  }\n  return { statusCode: 200, body: { accepted: true } };\n}</code></pre></div><p>返回普通 JSON 时使用 HTTP 200。<code>statusCode</code> 必须是 200–599 的整数；204、205、304 不带响应正文。响应固定为 JSON，不支持返回 HTML、二进制流或自定义任意响应头。</p>"
      },
      {
        "id": "runtime",
        "title": "运行时范围",
        "body": "<div class=\"doc-callout\"><strong>QuickJS 业务运行时</strong><p>函数不是完整的 Node.js 进程。目前不提供 npm 安装、模块导入、fetch、Node.js API、文件系统、原始 SQL、定时器、Cron 或持久异步任务队列。</p></div><p>适合 JSON 转换、字段校验、配置保存、数据清洗和轻量业务计算。所有需要完成的 storage / files 操作都必须 <code>await</code>。资源与调用配额详见 <a data-article=\"limits\" href=\"/docs.html?article=limits\">运行边界</a>。</p>"
      }
    ],
    "sources": "apps/platform/README.md · 当前运行范围、函数协议；apps/platform/lib/sandbox-core.ts 的运行模型"
  },
  {
    "id": "storage",
    "icon": "▤",
    "title": "数据存储",
    "description": "在函数内持久化 JSON 数据，使用修订标记处理并发更新。",
    "sections": [
      {
        "id": "scope",
        "title": "数据归属与环境",
        "body": "<p>数据按<strong>工作空间、函数、环境</strong>划分。同一个 key 在不同函数或 test / production 环境里代表不同记录。运行时绑定真实归属，调用方不能通过事件参数切换数据空间。</p><div class=\"doc-callout neutral\"><strong>代码版本与数据分开管理</strong><p>同一函数的所有发布版本共享该函数的生产数据。发布或回滚代码不会复制、恢复或清空数据。当前不提供跨函数共享数据空间，也不提供测试数据一键发布。</p></div>"
      },
      {
        "id": "methods",
        "title": "四个异步方法",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">方法</th><th scope=\"col\">返回或行为</th></tr></thead><tbody><tr><td><code>get(key)</code></td><td>返回包含 value、revision 等信息的记录；不存在时返回 null。</td></tr><tr><td><code>set(key, value, options?)</code></td><td>新增或覆盖 JSON，返回 key、revision、bytes、updatedAt。</td></tr><tr><td><code>delete(key, options?)</code></td><td>返回 boolean，说明是否删除记录。</td></tr><tr><td><code>list({ prefix?, cursor?, limit? })</code></td><td>返回 <code>{ items, nextCursor }</code>；items 是元数据，不含 value。</td></tr></tbody></table></div><p>以上方法均需 await。JSON null 与 key 不存在不同：前者得到含 <code>value: null</code> 的记录，后者直接返回 null。</p>"
      },
      {
        "id": "example",
        "title": "保存与读取配置",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>export async function handler(event, context) {\n  const key = &quot;site-settings&quot;;\n  if (event.method === &quot;POST&quot;) {\n    const title = event.body?.title;\n    if (typeof title !== &quot;string&quot; || !title.trim()) {\n      return { statusCode: 400, body: { error: &quot;title 不能为空&quot; } };\n    }\n    const saved = await context.storage.set(key, { title: title.trim() });\n    return { statusCode: 200, body: saved };\n  }\n  const item = await context.storage.get(key);\n  return { statusCode: 200, body: { item } };\n}</code></pre></div><p>写入事件可使用 <code>{ \"method\": \"POST\", \"body\": { \"title\": \"我的应用\" } }</code>。在控制台“数据存储”选择对应函数和环境后，可以查看、编辑及导出记录。</p>"
      },
      {
        "id": "revision",
        "title": "用 revision 保护更新",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>const item = await context.storage.get(&quot;settings&quot;);\n\nif (item) {\n  await context.storage.set(\n    &quot;settings&quot;,\n    { ...item.value, theme: &quot;dark&quot; },\n    { ifRevision: item.revision },\n  );\n} else {\n  await context.storage.set(\n    &quot;settings&quot;,\n    { theme: &quot;dark&quot; },\n    { ifRevision: null },\n  );\n}</code></pre></div><p><code>ifRevision: null</code> 表示只创建不存在的 key。传入字符串修订只更新对应版本；删除操作也接受字符串修订，但不接受 null。冲突返回 <code>STORAGE_CONFLICT</code>，应重新读取、合并后再显式重试。</p>"
      },
      {
        "id": "consistency",
        "title": "写入与失败的关系",
        "body": "<p>每次存储写入独立提交。后续函数抛错、超时或客户端中断不会撤销已提交的数据；超时也不能证明写入失败。</p><div class=\"doc-callout\"><strong>设计可恢复的业务动作</strong><p>当前没有多操作事务、自动重试、TTL 或跨 HTTP 重试的内置幂等协议。使用稳定业务 key 与修订条件，先检查原状态再决定重试。</p></div><p>单值上限 32 KiB；每次调用 storage 与 files 合计最多 20 次操作，同时在途最多 4 次。详细配额见 <a data-article=\"limits\" href=\"/docs.html?article=limits\">运行边界</a>。</p>"
      }
    ],
    "sources": "apps/platform/README.md · 函数业务数据存储、并发保护、失败与截止时间"
  },
  {
    "id": "files",
    "icon": "▧",
    "title": "文件上传",
    "description": "由云函数管理上传会话，客户端传输文件字节，再保存业务引用。",
    "sections": [
      {
        "id": "flow",
        "title": "一次完整的上传",
        "body": "<ol><li><strong>创建会话：</strong>函数调用 <code>context.files.createUpload</code>，传入文件名、大小与稳定 requestId。</li><li><strong>传输文件：</strong>客户端将原始字节 PUT 到返回的同源平台地址。</li><li><strong>确认结果：</strong>函数查询上传会话，确认状态为 ready。</li><li><strong>保存引用：</strong>业务函数用稳定 key 保存 fileId，供后续查询使用。</li></ol><div class=\"doc-callout\"><strong>文件字节不进入沙箱</strong><p>云函数处理 JSON 元数据和会话。图片、附件不会进入 64 KiB 的函数 JSON 输入，也不会进入 QuickJS 内存。上传地址仍要求同一服务下的有效身份。</p></div>"
      },
      {
        "id": "start",
        "title": "使用上传模板",
        "body": "<p>在控制台创建 <code>file-upload</code> 函数，选择“文件上传”模板并发布。在<strong>同一个已登录服务来源</strong>打开 <code>/examples/function-upload.html</code>，确认函数与生产环境后上传。</p><p>演示只调用已发布函数，不会自动创建、修改或发布线上函数。控制台调试使用 test，浏览器上传示例使用 production。</p>"
      },
      {
        "id": "api",
        "title": "context.files 方法",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">方法</th><th scope=\"col\">用途</th></tr></thead><tbody><tr><td><code>createUpload({ name, size, contentType?, requestId })</code></td><td>创建或复用上传会话。</td></tr><tr><td><code>getUpload(uploadId)</code></td><td>查询会话状态和已知文件结果。</td></tr><tr><td><code>cancelUpload(uploadId)</code></td><td>取消尚未完成的会话；pending 表示仍待清理。</td></tr><tr><td><code>get(fileId)</code></td><td>读取 ready 文件元数据；不存在或未就绪返回 null。</td></tr><tr><td><code>list({ prefix?, cursor?, limit? })</code></td><td>分页查询 ready 文件元数据。</td></tr></tbody></table></div><p>所有方法异步。<code>completeUpload</code> 是模板的业务动作与上传客户端方法，不是 context.files 的宿主方法。函数不能读取文件二进制内容。</p>"
      },
      {
        "id": "client",
        "title": "接入浏览器上传客户端",
        "body": "<p>以下代码运行在你的<strong>浏览器应用</strong>中，并与 CloudFn 服务保持同源；不要放进云函数沙箱。将函数入口和 tenantId 换成控制台的真实值。</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>javascript</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>import { createUploadClient } from &quot;/cloudfn-upload.js&quot;;\n\nconst file = document.querySelector(&#x27;input[type=&quot;file&quot;]&#x27;).files[0];\nif (!file) throw new Error(&quot;请先选择一个文件&quot;);\nconst client = createUploadClient({\n  endpoint: &quot;/t/your-workspace/f/file-upload&quot;,\n  tenantId: &quot;ten_REPLACE_WITH_REAL_WORKSPACE_ID&quot;,\n});\nconst requestId = crypto.randomUUID();\n\nconst result = await client.uploadFile(file, {\n  requestId, // 保存下来，同一次上传的重试继续使用。\n  onSession(session) {\n    console.log(session.uploadId, session.status);\n  },\n  onStage(stage) {\n    console.log(stage);\n  },\n});\nconsole.log(result.file.id);</code></pre></div><p>SDK 使用真实阶段反馈，不提供估算字节进度。ready 阶段代表文件和业务引用均已确认。普通上传通常包含两次函数 HTTP 调用，原始文件 PUT 不经过函数执行入口。</p>"
      },
      {
        "id": "recovery",
        "title": "恢复与文件管理",
        "body": "<p>网络中断后保留 requestId / uploadId，先查询原会话。已 ready 的文件可以继续完成业务引用；其他处理中状态需要检查或清理。停止本地传输不等于取消服务端会话。</p><p>已完成文件不能用 cancelUpload 取消，应在文件管理页通过修订保护明确删除。删除文件不会自动移除 JSON 里的业务引用。</p><div class=\"doc-callout neutral\"><strong>当前文件范围</strong><p>单文件最多 10 MiB；每工作空间合计 1000 个文件 / 1 GiB，包含待处理预留。支持 PNG、JPEG、WebP 同源预览；普通附件以受保护的下载方式返回。没有匿名上传、公开预签名 URL 或跨源上传扩展。</p></div>"
      }
    ],
    "sources": "apps/platform/README.md · 图片与文件存储；docs/platform/function-upload-v0.4.md；packages/upload-client/src/index.ts"
  },
  {
    "id": "workspaces",
    "icon": "◫",
    "title": "多工作空间",
    "description": "通过工作空间组织函数、数据与成员，用受限 API Key 连接服务端程序。",
    "sections": [
      {
        "id": "workspace",
        "title": "工作空间就是租户",
        "body": "<p>函数、版本、业务数据、文件、调用配额与执行准入归属于工作空间。用户可以加入多个空间；服务账号通过 API Key 访问明确允许的函数和环境。</p><p>个人空间保留既有资源归属。团队空间可创建、重命名，所有者可以暂停或恢复服务。访问标识 slug 在当前版本保持不变。</p>"
      },
      {
        "id": "roles",
        "title": "成员角色",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">操作</th><th scope=\"col\">Owner</th><th scope=\"col\">Admin</th><th scope=\"col\">Developer</th><th scope=\"col\">Viewer</th></tr></thead><tbody><tr><td>查看空间和函数概要</td><td>✓</td><td>✓</td><td>✓</td><td>✓</td></tr><tr><td>编辑草稿、调试、测试数据</td><td>✓</td><td>✓</td><td>✓</td><td>—</td></tr><tr><td>生产调用、生产数据与文件</td><td>✓</td><td>✓</td><td>—</td><td>—</td></tr><tr><td>发布、回滚与源码导出</td><td>✓</td><td>✓</td><td>—</td><td>—</td></tr><tr><td>服务密钥与管理审计</td><td>✓</td><td>✓</td><td>—</td><td>—</td></tr><tr><td>管理 Developer / Viewer</td><td>✓</td><td>✓</td><td>—</td><td>—</td></tr><tr><td>管理 Admin / 转移所有权</td><td>✓</td><td>—</td><td>—</td><td>—</td></tr></tbody></table></div><p>Viewer 仅查看概要，无法获取草稿、输入输出或日志；Developer 的数据与日志范围限于测试环境。授权在服务端执行。</p>"
      },
      {
        "id": "invite",
        "title": "邀请团队成员",
        "body": "<ol><li>在“团队与权限”取得对方用户 ID，或使用受信身份提供方验证的邮箱。</li><li>选择角色，生成定向的一次性邀请链接。</li><li>将链接交给对方；受邀方用匹配身份登录，核对并接受邀请。</li></ol><p>生成邀请不会自动发送邮件或消息。托管站点的访问权限与工作空间权限分别校验；加入空间不会自动扩大站点的访问范围。</p>"
      },
      {
        "id": "keys",
        "title": "为应用创建 API Key",
        "body": "<p>在目标空间的“服务密钥”中选择允许的函数、环境、范围和过期时间。原始密钥只展示一次，数据库保存哈希；请保存在服务端的密钥管理中。</p><div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">范围</th><th scope=\"col\">能力</th></tr></thead><tbody><tr><td><code>functions:invoke</code></td><td>调用白名单内已发布函数及允许的环境。</td></tr><tr><td><code>files:upload</code></td><td>创建、查询、取消上传会话和 PUT 文件字节。</td></tr><tr><td><code>files:read</code></td><td>读取文件元数据、列表和受保护的文件内容。</td></tr></tbody></table></div><p>API Key 必须使用显式租户路径；不提供草稿编辑、发布、任意调试或原始 JSON 数据管理权限。不要把管理员令牌或服务密钥放进网页前端与 URL。</p>"
      },
      {
        "id": "routes",
        "title": "两种 ID，两类路径",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">用途</th><th scope=\"col\">路径</th></tr></thead><tbody><tr><td>生产函数调用</td><td><code>/t/:tenantSlug/f/:name</code></td></tr><tr><td>函数管理</td><td><code>/api/tenants/:tenantId/functions</code></td></tr><tr><td>空间成员</td><td><code>/api/tenants/:tenantId/members</code></td></tr><tr><td>调用日志</td><td><code>/api/tenants/:tenantId/logs</code></td></tr><tr><td>服务密钥</td><td><code>/api/tenants/:tenantId/keys</code></td></tr></tbody></table></div><p><code>tenantId</code> 是不可变 ID，<code>tenantSlug</code> 是可读的访问标识。旧的 <code>/f/:name</code> 和 <code>/api/functions</code> 仅映射到登录用户的个人空间。</p>"
      }
    ],
    "sources": "docs/platform/tenancy-v0.6.md · 快速开始、角色矩阵、API 路径、服务密钥"
  },
  {
    "id": "deployment",
    "icon": "◇",
    "title": "部署指南",
    "description": "选择合适的部署方式，把代码、业务数据与文件保存在明确的位置。",
    "sections": [
      {
        "id": "options",
        "title": "选择运行方式",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">方式</th><th scope=\"col\">服务与执行</th><th scope=\"col\">数据与文件</th></tr></thead><tbody><tr><td>Sites 托管</td><td>Cloudflare Workers / Vinext + QuickJS</td><td>D1 元数据 + 私有对象存储</td></tr><tr><td>Node.js 自托管</td><td>Node.js 24 + Worker Threads + QuickJS</td><td>SQLite + 本地私有文件目录</td></tr><tr><td>Docker Compose</td><td>源码内 Dockerfile 构建自托管服务</td><td>cloudfn-data 持久命名卷</td></tr></tbody></table></div><div class=\"doc-callout neutral\"><strong>开始之前</strong><p>以下自托管步骤以<strong>已取得 CloudFn Lite v0.7.0 源码并进入 cloudfn 工作区根目录</strong>为前提。Node 路径需要 Node.js 24、pnpm 11.25.0 和可写数据目录；Docker 路径需要 Docker Engine 与 Compose。请取得项目源码后，再执行以下命令。</p></div>"
      },
      {
        "id": "node",
        "title": "通过 Node.js 启动",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>pnpm install --frozen-lockfile\npnpm run build:selfhost\nexport ADMIN_TOKEN=&quot;$(openssl rand -hex 32)&quot;\nexport PUBLIC_ORIGIN=&quot;http://localhost:3000&quot;\npnpm run start:selfhost</code></pre></div><p>访问 <code>http://localhost:3000</code>，使用生成的 ADMIN_TOKEN 登录。将令牌保存到密码管理器；终端退出后环境变量可能丢失。服务默认监听 <code>127.0.0.1:3000</code>，启动时自动应用数据库迁移。</p><p>默认数据库是 <code>apps/platform/data/cloudfn.sqlite</code>，文件目录是 <code>apps/platform/data/files</code>。请把这些路径放在持久可写磁盘上。</p><p>从旧目录升级时，使用 <code>DB_PATH</code> 与 <code>FILES_DIR</code> 指向原有数据的绝对路径。整理源码目录不会自动搬迁业务数据。</p>"
      },
      {
        "id": "docker",
        "title": "通过 Docker Compose 部署",
        "body": "<div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>cp apps/platform/deploy/env.example apps/platform/.env\nchmod 600 apps/platform/.env</code></pre></div><p>编辑 <code>apps/platform/.env</code>，填入至少 32 字符的随机 <code>ADMIN_TOKEN</code> 和真实 <code>PUBLIC_ORIGIN</code>。可使用 <code>openssl rand -hex 32</code> 生成随机值。随后启动：</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>docker compose --project-directory apps/platform -f apps/platform/compose.yaml up -d --build\ndocker compose --project-directory apps/platform -f apps/platform/compose.yaml logs -f cloudfn</code></pre></div><p>Compose 将端口绑定到宿主回环地址，数据库和文件放入 <code>cloudfn-data</code> 命名卷。默认限制为 3 CPU / 4 GiB，使用非 root 用户、只读根文件系统及有限临时空间。</p><div class=\"doc-callout neutral\"><strong>保护持久化数据</strong><p>日常停止服务不要追加 <code>docker compose down -v</code> 中的 <code>-v</code>，它会删除命名卷。源码中的 Docker 配置应在你的目标服务器实际构建、启动和验收；本官网未代替你运行容器验收。</p></div><p>已有 Compose 部署迁移目录时，保留原来的 <code>COMPOSE_PROJECT_NAME</code> 或 <code>--project-name</code>，让服务继续使用原有数据卷。</p>"
      },
      {
        "id": "config",
        "title": "常用配置",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">变量</th><th scope=\"col\">用途 / 默认</th></tr></thead><tbody><tr><td><code>ADMIN_TOKEN</code></td><td>至少 32 字符的随机初始管理员令牌。</td></tr><tr><td><code>PUBLIC_ORIGIN</code></td><td>浏览器使用的真实来源，含协议与端口，不含路由。</td></tr><tr><td><code>DB_PATH</code></td><td>默认 data/cloudfn.sqlite，相对于 apps/platform。</td></tr><tr><td><code>FILES_DIR</code></td><td>默认 data/files，相对于 apps/platform；Docker 使用 /data/files。</td></tr><tr><td><code>EXECUTION_CONCURRENCY</code></td><td>自托管默认 4；允许 1–8。</td></tr><tr><td><code>EXECUTION_QUEUE_LIMIT</code></td><td>默认 8；设为 0 可关闭等待队列。</td></tr><tr><td><code>FILE_UPLOADS_ENABLED</code></td><td>设为 false 暂停新上传，保留读取与清理。</td></tr><tr><td><code>OIDC_ISSUER / OIDC_CLIENT_ID</code></td><td>配置自托管多人登录；secret 按身份提供方要求设置。</td></tr></tbody></table></div><p>管理员令牌代表初始部署管理员个人身份，不绕过其他空间的成员权限。团队成员应使用独立 OIDC 身份。回调为 <code>https://你的域名/auth/oidc/callback</code>。</p>"
      },
      {
        "id": "https",
        "title": "接入 HTTPS",
        "body": "<p>服务端保持回环监听，通过反向代理提供 HTTPS。例如在独立安装的 Caddy 中配置：</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>caddyfile</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>functions.example.com {\n  reverse_proxy 127.0.0.1:3000\n}</code></pre></div><p>将域名 DNS 指向服务器，将 PUBLIC_ORIGIN 更新为真实 HTTPS 来源后重启服务。示例域名需要替换；域名与证书由你的部署环境管理。</p>"
      },
      {
        "id": "backup",
        "title": "备份与恢复",
        "body": "<p>要保留数据库状态、原 fileId 和文件内容，先停止服务、维护任务与所有可能写入对象的进程，再进入 <code>apps/platform</code> 执行联合离线备份：</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>cd apps/platform\nnode --import tsx deploy/backup-files.ts --offline \\\n  --db ./data/cloudfn.sqlite --files ./data/files \\\n  ./backups/cloudfn-backup</code></pre></div><p>目标目录必须尚不存在。保持在 <code>apps/platform</code> 目录，恢复到新的目录：</p><div class=\"doc-code\"><div class=\"doc-code-header\"><span>bash</span><button class=\"doc-copy\" type=\"button\" aria-label=\"复制代码\">复制代码</button></div><pre><code>node --import tsx deploy/restore-files.ts --offline \\\n  ./backups/cloudfn-backup ./restored/cloudfn</code></pre></div><p>核验结果、保留旧数据，再让停止中的服务指向恢复后的数据库与文件目录。单独导出 SQLite、函数 JSON 或文件清单都不等于完整备份。</p>"
      }
    ],
    "sources": "apps/platform/README.md · 本地运行、Docker Compose、HTTPS、备份与恢复；apps/platform/compose.yaml；apps/platform/deploy/env.example；工作区 package.json"
  },
  {
    "id": "limits",
    "icon": "⊞",
    "title": "运行边界",
    "description": "理解当前版本的执行范围与固定配额，按真实业务负载选择使用方式。",
    "sections": [
      {
        "id": "fit",
        "title": "适用范围",
        "body": "<p>CloudFn Lite 面向个人与可信团队，适合 JSON 转换、参数校验、配置保存、数据清洗和轻量业务计算。当前版本具有执行隔离、权限与资源限制，但不承诺公开接收任意陌生代码的平台运营等级。</p><div class=\"doc-callout neutral\"><strong>当前不提供的能力</strong><p>npm 包安装、模块导入、fetch、Node.js API、文件系统、原始 SQL、任意网络出站、Cron、持久异步队列与多记录事务。目前没有套餐计费或付费 SLA。</p></div>"
      },
      {
        "id": "execution",
        "title": "函数执行",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">项目</th><th scope=\"col\">当前默认值 / 上限</th></tr></thead><tbody><tr><td>函数源码</td><td>64 KiB</td></tr><tr><td>函数输入 / 输出</td><td>各 64 KiB</td></tr><tr><td>QuickJS 客体内存</td><td>24 MiB</td></tr><tr><td>CPU 执行预算</td><td>1000 ms 时间检查 + 独立指令中断预算</td></tr><tr><td>整体截止时间</td><td>5000 ms，包含存储等待；自托管外层另设 6000 ms</td></tr><tr><td>每次日志</td><td>最多 100 条，总计约 16 KiB</td></tr><tr><td>storage + files 操作</td><td>每次调用合计 20 次，同时在途最多 4 次</td></tr></tbody></table></div><p>CPU 预算不是恰好 1000 ms 的墙钟保证。QuickJS 内存上限也不代表整个服务进程只占用 24 MiB。已发送的写入可能在调用超时后完成。</p>"
      },
      {
        "id": "workspace-quota",
        "title": "工作空间配额",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">项目</th><th scope=\"col\">当前值</th></tr></thead><tbody><tr><td>函数数量</td><td>50 个 / 工作空间</td></tr><tr><td>每函数版本</td><td>100 个</td></tr><tr><td>调用频率</td><td>60 次 / 分钟，包含调试</td></tr><tr><td>发布频率</td><td>20 次 / 分钟</td></tr><tr><td>日志保留</td><td>最新 1000 次调用</td></tr><tr><td>业务 JSON</td><td>2000 个 key / 10 MiB；单值最多 32 KiB</td></tr><tr><td>文件</td><td>1000 个 / 1 GiB；单文件最多 10 MiB</td></tr><tr><td>活动上传</td><td>2 个；新初始化最多 30 次 / 分钟</td></tr></tbody></table></div><p>配额包括空间内各函数与测试、生产环境。文件预算还包括待处理预留。</p>"
      },
      {
        "id": "concurrency",
        "title": "并发与有界等待",
        "body": "<div class=\"doc-table-wrap\"><table class=\"doc-table\"><thead><tr><th scope=\"col\">预算</th><th scope=\"col\">v0.7 默认</th></tr></thead><tbody><tr><td>自托管执行槽</td><td>4，可配置 1–8</td></tr><tr><td>每空间执行并发</td><td>2，调试、生产调用、发布校验共用</td></tr><tr><td>每进程 / isolate 等待</td><td>8 个；每租户最多 2 个</td></tr><tr><td>队列载荷 / 等待期限</td><td>合计 2 MiB / 最多 500 ms</td></tr><tr><td>普通 HTTP 在途</td><td>64</td></tr><tr><td>文件 HTTP 传输</td><td>4，独立预算</td></tr></tbody></table></div><p>排队不占执行租约。过载可能返回 <code>EXECUTION_BUSY</code> / 503，达到调用频率限制可能返回 <code>RATE_LIMITED</code> / 429。客户端应区分限流、排队与业务错误，并按操作的幂等性决定是否重试。</p>"
      },
      {
        "id": "scale",
        "title": "扩容与数据边界",
        "body": "<p>自托管 Node + SQLite 方案按单实例设计。增加机器需要另外设计统一入口、身份登录事务、数据访问和文件存储，不能直接把每台机器的本机 SQLite 与目录视为共享状态。</p><p>实际承载能力取决于函数计算、存储操作和服务器配置。执行槽数量是资源控制项，不等于吞吐量承诺；上线前应使用目标业务在目标机器验证。</p>"
      }
    ],
    "sources": "apps/platform/README.md · 当前运行范围与限制表；docs/platform/concurrency-v0.7.md；docs/platform/tenancy-v0.6.md"
  },
  {
    "id": "changelog",
    "icon": "◷",
    "title": "更新日志",
    "description": "了解 CloudFn Lite 从基础函数到文件、团队与并发管理的迭代。",
    "sections": [
      {
        "id": "v07",
        "title": "v0.7.0 · 有界并发",
        "body": "<p>以自托管 4 个执行槽为默认起点，新增认证前入口保护、有界短队列、按租户轮转调度，以及排队与执行租约分离。</p><ul><li>全局与单租户等待预算、队列载荷与截止时间。</li><li>客户端取消、排队过期、Worker 退出及停机回收。</li><li>新增网关数据库调用指标，便于区分执行与入口成本。</li></ul><p>使用前了解 <a data-article=\"limits\" href=\"/docs.html?article=limits\">运行边界</a> 与 <a data-article=\"deployment\" href=\"/docs.html?article=deployment\">部署配置</a>。</p>"
      },
      {
        "id": "v06",
        "title": "v0.6.0 · 多工作空间",
        "body": "<ul><li>个人与团队工作空间、定向邀请和四种成员角色。</li><li>限定函数、环境与范围的 API Key，支持过期与撤销。</li><li>服务端统一授权、管理审计、数据库租约并发准入。</li><li>自托管可选 OIDC 登录与可撤销会话。</li></ul><p><a data-article=\"workspaces\" href=\"/docs.html?article=workspaces\">查看多工作空间文档</a></p>"
      },
      {
        "id": "v05",
        "title": "v0.5.0 · 执行效率优化",
        "body": "<ul><li>自托管常驻 Worker 池与启动预热。</li><li>有界源码校验缓存，保留逐次独立的运行上下文。</li><li>阶段耗时、数据库操作与执行器复用信息。</li></ul><p>历史基准仅描述当时版本与测试环境，不代表所有部署的性能。</p>"
      },
      {
        "id": "v04",
        "title": "v0.4.0 · 云函数管理上传",
        "body": "<ul><li>函数创建、查询与取消受控上传会话。</li><li>独立 ESM 上传客户端和文件上传函数模板。</li><li>使用原 requestId / uploadId 显式恢复中断流程。</li></ul><p><a data-article=\"files\" href=\"/docs.html?article=files\">查看文件上传文档</a></p>"
      },
      {
        "id": "v03",
        "title": "v0.3.0 · 图片与文件",
        "body": "<ul><li>私有文件上传、状态查询、下载和图片同源预览。</li><li>按函数与测试 / 生产环境划分文件资源。</li><li>带修订保护的管理操作，以及文件内容备份与恢复流程。</li></ul>"
      },
      {
        "id": "foundation",
        "title": "基础能力",
        "body": "<p>函数创建、编辑、保存草稿与调试；不可变发布版本、历史回滚、执行日志与资料导出；通过 <code>context.storage</code> 读写 JSON 业务数据。</p><div class=\"doc-callout neutral\"><strong>版本说明</strong><p>本页根据现有 v0.7.0 源码与版本说明整理。公开源码发布、商业套餐和新的平台能力，以后续明确发布内容为准。</p></div>"
      }
    ],
    "sources": "apps/platform/README.md；docs/platform/concurrency-v0.7.md；docs/platform/tenancy-v0.6.md；docs/platform/performance-v0.5.md；docs/platform/function-upload-v0.4.md；docs/platform/files-v0.3.md"
  }
];
