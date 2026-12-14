/**
 * CloudFn Lite v0.3.0 — 完整 Todo 增删查改示例
 * 新建函数 todo-crud，将本文件完整粘贴到编辑器中。
 *
 * GET  /f/todo-crud?id=task-001             查询一条
 * GET  /f/todo-crud?limit=10&cursor=...     分页查询
 * POST /f/todo-crud  { action: "create", id, title, done? }
 * POST /f/todo-crud  { action: "update", id, revision, title?, done? }
 * POST /f/todo-crud  { action: "delete", id, revision }
 *
 * 调试使用 test；发布后的 HTTP 调用使用 production。
 * 托管站点要求登录；自托管可由可信服务端使用管理员 Bearer 令牌。
 * revision 必须使用上次读取/写入返回的实际值。
 * 数据只存 { title, done }，时间与 revision 使用平台返回的元数据。
 * 本例保留完整 JSON CRUD；图片/文件可在控制台「文件存储」上传，
 * 在业务 JSON 中另存 fileId，使用 context.files 查询同一函数与环境的元数据。
 */

const PREFIX = "todo:";

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function parseId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    fail(400, "INVALID_ID", "id 须为 1–64 位字母、数字、下划线或短横线，首位为字母或数字。");
  }
  return id;
}

function parseTitle(title) {
  if (typeof title !== "string" || !title.trim() || title.trim().length > 200) {
    fail(400, "INVALID_TITLE", "title 必须为非空字符串，去除首尾空白后最多 200 个 UTF-16 单元。");
  }
  return title.trim();
}

function parseDone(done) {
  if (typeof done !== "boolean") fail(400, "INVALID_DONE", "done 必须为 true 或 false。");
  return done;
}

function present(record) {
  const value = record.value;
  // 仅返回已知小字段，避免管理页手动写入大对象后列表超过响应上限。
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      typeof value.title !== "string" || !value.title.trim() ||
      value.title.length > 200 || typeof value.done !== "boolean") {
    fail(409, "INVALID_STORED_DATA", "记录格式不符合本示例，请在数据存储页检查 title 与 done。");
  }
  return {
    id: record.key.slice(PREFIX.length),
    title: value.title,
    done: value.done,
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function handler(event, context) {
  const storage = context.storage;
  const reply = (statusCode, data) => ({
    statusCode,
    body: { environment: context.environment, ...data },
  });

  try {
    const method = event?.method;
    if (method === "GET") {
      const query = event.query ?? {};
      if (Object.hasOwn(query, "id")) {
        const record = await storage.get(PREFIX + parseId(query.id));
        if (!record) fail(404, "NOT_FOUND", "记录不存在。");
        return reply(200, { item: present(record) });
      }

      const limit = query.limit === undefined ? 10 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
        fail(400, "INVALID_LIMIT", "limit 必须是 1–10 的整数。");
      }
      const page = await storage.list({
        prefix: PREFIX,
        limit,
        ...(query.cursor ? { cursor: query.cursor } : {}),
      });
      const items = [];
      // list 只返回元数据；顺序读详情，最多 1 + 10 = 11 次存储操作。
      for (const metadata of page.items) {
        const record = await storage.get(metadata.key);
        if (record) items.push(present(record)); // 允许记录恰好被并发删除。
      }
      return reply(200, { items, nextCursor: page.nextCursor });
    }

    if (method !== "POST") fail(405, "METHOD_NOT_ALLOWED", "本函数支持 GET 和 POST。");
    const body = event.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      fail(400, "INVALID_BODY", "请求体必须为 JSON 对象。");
    }
    if (!["create", "update", "delete"].includes(body.action)) {
      fail(400, "INVALID_ACTION", "action 必须是 create、update 或 delete。");
    }
    const id = parseId(body.id);
    const key = PREFIX + id;

    if (body.action === "create") {
      const value = {
        title: parseTitle(body.title),
        done: Object.hasOwn(body, "done") ? parseDone(body.done) : false,
      };
      // null 表示仅创建；相同 id 已存在时返回 409，防止覆盖。
      const saved = await storage.set(key, value, { ifRevision: null });
      return reply(201, {
        item: present({ ...saved, value, createdAt: saved.updatedAt }),
      });
    }

    if (typeof body.revision !== "string" || !body.revision.trim() || body.revision.length > 128) {
      fail(400, "REVISION_REQUIRED", "修改或删除必须携带上次读取获得的 revision。");
    }
    const current = await storage.get(key);
    if (!current) fail(404, "NOT_FOUND", "记录不存在。");
    if (current.revision !== body.revision) {
      fail(409, "STORAGE_CONFLICT", "记录已更新，请重新查询、合并修改后再提交。");
    }

    if (body.action === "delete") {
      // 即使前面的读取成功，也必须带条件删除，防止期间发生并发更新。
      const deleted = await storage.delete(key, { ifRevision: body.revision });
      return reply(200, { id, deleted });
    }

    if (!Object.hasOwn(body, "title") && !Object.hasOwn(body, "done")) {
      fail(400, "EMPTY_UPDATE", "至少提供 title 或 done 中的一个字段。");
    }
    const previous = present(current);
    const value = {
      title: Object.hasOwn(body, "title") ? parseTitle(body.title) : previous.title,
      done: Object.hasOwn(body, "done") ? parseDone(body.done) : previous.done,
    };
    // 继续使用客户端 revision；不能把它偷偷替换成新读到的版本。
    const saved = await storage.set(key, value, { ifRevision: body.revision });
    return reply(200, {
      item: present({ ...saved, value, createdAt: current.createdAt }),
    });
  } catch (error) {
    if (Number.isInteger(error?.status)) {
      return reply(error.status, { error: { code: error.code, message: error.message } });
    }
    // 平台将 STORAGE_CONFLICT 映射为 409，配额/大小为 413，限流为 429 等。
    throw error;
  }
}
