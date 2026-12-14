export const templates = {
  hello: `export async function handler(event, context) {
  const name = event.query?.name || event.body?.name || "World";
  console.log("Hello function invoked", name);
  return {
    statusCode: 200,
    body: { message: \`Hello, \${name}!\`, requestId: context.invocationId },
  };
}
`,
  transform: `export async function handler(event, context) {
  const items = event.body?.items ?? [];
  if (!Array.isArray(items)) {
    return { statusCode: 400, body: { error: "items 必须为数组" } };
  }
  const result = items.map((item, index) => ({
    id: index + 1,
    name: String(item.name ?? "").trim(),
    price: Number(item.price) || 0,
  }));
  console.log("已处理", result.length, "条记录");
  return { statusCode: 200, body: { items: result, count: result.length } };
}
`,
  validate: `export async function handler(event, context) {
  const { email = "", name = "" } = event.body ?? {};
  const errors = [];
  if (!String(name).trim()) errors.push("请输入姓名");
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(email))) {
    errors.push("邮箱格式不正确");
  }
  console.log("校验完成", { valid: errors.length === 0 });
  return { statusCode: errors.length ? 422 : 200, body: { valid: errors.length === 0, errors } };
}
`,
  blank: `export async function handler(event, context) {
  // event.body 是 POST 请求体；event.query 是 URL 查询参数。
  return { statusCode: 200, body: { ok: true } };
}
`,
  storage: `export async function handler(event, context) {
  // 调试使用 test 空间，发布后的 HTTP 调用使用 production 空间。
  const key = "site-settings";
  if (event.method === "POST") {
    const title = event.body?.title;
    if (typeof title !== "string" || !title.trim()) {
      return { statusCode: 400, body: { error: "title 必须是非空字符串" } };
    }
    const options = Object.hasOwn(event.body, "ifRevision")
      ? { ifRevision: event.body.ifRevision } : {};
    const saved = await context.storage.set(key, { title: title.trim() }, options);
    console.log("设置已保存", context.environment, saved.revision);
    return { statusCode: 200, body: { saved: true, environment: context.environment, ...saved } };
  }
  const item = await context.storage.get(key);
  return { statusCode: 200, body: { environment: context.environment, item } };
}
`,
  files: `export async function handler(event, context) {
  // 先在“文件存储”中，为当前函数上传一个文件。
  // 调试使用 test，发布后的 HTTP 调用使用 production。
  const fileId = event.query?.fileId ?? event.body?.fileId;
  if (fileId !== undefined) {
    if (typeof fileId !== "string" || !fileId) {
      return { statusCode: 400, body: { error: "fileId 必须为非空字符串。" } };
    }
    const file = await context.files.get(fileId);
    if (!file) {
      return { statusCode: 404, body: { error: "当前函数与环境内没有这个可用文件。" } };
    }
    // 可将 file.id 保存到 context.storage 的业务 JSON 中。
    // downloadPath 是需要登录的文件地址，不是公开分享链接。
    return { statusCode: 200, body: { environment: context.environment, file } };
  }
  const page = await context.files.list({ limit: 20 });
  return { statusCode: 200, body: { environment: context.environment, ...page } };
}
`,
  upload: `export async function handler(event, context) {
  // 已发布的 HTTP 调用使用 production；控制台调试使用 test。
  // 云函数处理 JSON 会话，文件字节由客户端直接 PUT 到平台地址。
  if (event.method !== "POST") {
    return { statusCode: 405, body: { error: { code: "METHOD_NOT_ALLOWED", message: "请使用 POST JSON 请求。" } } };
  }
  const body = event.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { statusCode: 400, body: { error: { code: "INVALID_REQUEST", message: "请求体必须是 JSON 对象。" } } };
  }
  if (body.action === "createUpload") {
    const session = await context.files.createUpload({
      name: body.name,
      size: body.size,
      contentType: body.contentType ?? "application/octet-stream",
      requestId: body.requestId,
    });
    return { statusCode: session.reused ? 200 : 201, body: session };
  }
  if (body.action === "getUpload") {
    return { statusCode: 200, body: await context.files.getUpload(body.uploadId) };
  }
  if (body.action === "cancelUpload") {
    const result = await context.files.cancelUpload(body.uploadId);
    return { statusCode: result.pending ? 202 : 200, body: result };
  }
  if (body.action === "completeUpload") {
    const session = await context.files.getUpload(body.uploadId);
    if (session.status !== "ready" || !session.file) {
      return { statusCode: 409, body: { error: { code: "FILE_NOT_READY", message: "文件尚未确认可用，请先检查原上传状态。" }, session } };
    }
    const file = session.file;
    const key = "file:" + file.id;
    let record = await context.storage.get(key);
    let created = false;
    if (!record) {
      try {
        await context.storage.set(key, { kind: "cloudfn-file-reference-v1", fileId: file.id }, { ifRevision: null });
        created = true;
      } catch (error) {
        // 另一个 complete 可能已创建记录；只核对，不无条件覆盖。
        if (error?.code !== "STORAGE_CONFLICT") throw error;
      }
      record = await context.storage.get(key);
    }
    if (!record || record.value?.kind !== "cloudfn-file-reference-v1" || record.value?.fileId !== file.id) {
      return { statusCode: 409, body: { error: { code: "FILE_REFERENCE_CONFLICT", message: "此 key 已有不匹配的业务记录。请核对数据，不要覆盖原记录。" }, file } };
    }
    return { statusCode: created ? 201 : 200, body: { file, record, reused: !created } };
  }
  return { statusCode: 400, body: { error: { code: "INVALID_ACTION", message: "action 须为 createUpload、getUpload、cancelUpload 或 completeUpload。" } } };
}
`,
} as const;
