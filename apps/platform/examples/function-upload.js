export async function handler(event, context) {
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
