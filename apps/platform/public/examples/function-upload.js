import { createUploadClient, UploadClientError } from "/cloudfn-upload.js";

const byId = (id) => document.getElementById(id);
const elements = {
  form: byId("upload-form"), tenantId: byId("tenant-id"), tenantSlug: byId("tenant-slug"), endpointPrefix: byId("endpoint-prefix"), functionName: byId("function-name"), file: byId("source-file"), summary: byId("file-summary"),
  confirm: byId("production-confirm"), start: byId("start-upload"), stop: byId("stop-transfer"), requestId: byId("request-id"), uploadId: byId("upload-id"),
  check: byId("check-upload"), complete: byId("complete-upload"), cancel: byId("cancel-upload"), reset: byId("new-attempt"),
  badge: byId("state-badge"), message: byId("status-message"), output: byId("result-output"), copy: byId("copy-result"),
};
const stages = { creating: "正在创建上传会话", uploading: "正在传输文件，等待服务端保存", checking: "正在核对原上传结果", completing: "文件已就绪，正在保存业务引用", ready: "上传与业务引用均已确认" };
const statuses = { pending: "等待文件传输", uploading: "服务端正在上传", ready: "文件可用", reconciling: "需要核对", deleting: "等待清理", deleted: "已取消", failed: "上传失败" };
let client = null;
let controller = null;
let busy = false;
let locked = false;
let session = null;
function newRequestId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return "upload_" + Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  }
  return "";
}
const initialScope = new URLSearchParams(window.location.hash.slice(1));
if (/^[A-Za-z0-9_-]{1,128}$/.test(initialScope.get("tenantId") ?? "")) elements.tenantId.value = initialScope.get("tenantId");
if (/^[a-z][a-z0-9-]{2,47}$/.test(initialScope.get("tenantSlug") ?? "")) elements.tenantSlug.value = initialScope.get("tenantSlug");
function updateEndpoint() { elements.endpointPrefix.textContent = "/t/" + (elements.tenantSlug.value.trim() || "…") + "/f/"; }
updateEndpoint();
elements.tenantSlug.addEventListener("input", updateEndpoint);
elements.requestId.value = newRequestId();

function renderControls() {
  elements.tenantId.disabled = busy || locked;
  elements.tenantSlug.disabled = busy || locked;
  elements.functionName.disabled = busy || locked;
  elements.file.disabled = busy || locked;
  elements.requestId.readOnly = busy || locked;
  elements.uploadId.readOnly = busy || !!session;
  elements.confirm.disabled = busy;
  elements.start.disabled = busy || !elements.file.files?.length;
  elements.stop.disabled = !busy;
  elements.check.disabled = busy || !elements.uploadId.value.trim();
  elements.complete.disabled = busy || !elements.uploadId.value.trim();
  elements.cancel.disabled = busy || !elements.uploadId.value.trim();
  elements.reset.disabled = busy;
}
function message(text, kind = "normal") { elements.message.textContent = text; elements.message.className = "status-message " + kind; }
function output(value) { elements.output.textContent = JSON.stringify({ scope: { tenantId: elements.tenantId.value.trim(), tenantSlug: elements.tenantSlug.value.trim(), functionName: elements.functionName.value.trim(), environment: "production" }, ...value }, null, 2); }
function stage(value) {
  elements.badge.textContent = value === "ready" ? "已完成" : value === "checking" ? "检查中" : "处理中";
  elements.badge.className = "state-badge " + (value === "ready" ? "ready" : "working");
  message(stages[value]);
  const index = value === "creating" ? 0 : value === "uploading" || value === "checking" ? 1 : 2;
  document.querySelectorAll("[data-stage]").forEach((item, position) => {
    item.classList.toggle("active", position === index && value !== "ready");
    item.classList.toggle("done", position < index || value === "ready");
  });
}
function remember(value) { session = value; elements.uploadId.value = value.uploadId; output({ requestId: elements.requestId.value, session: value }); renderControls(); }
function getClient() {
  if (!client) {
    const name = elements.functionName.value.trim();
    if (!/^[a-z][a-z0-9-]{1,47}$/.test(name)) throw new Error("函数名须为 2–48 位小写字母、数字或连字符，以字母开头。");
    const tenantId = elements.tenantId.value.trim(); const tenantSlug = elements.tenantSlug.value.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) || !/^[a-z][a-z0-9-]{2,47}$/.test(tenantSlug)) throw new Error("请从控制台复制准确的工作空间 ID 与访问标识。");
    client = createUploadClient({ endpoint: "/t/" + tenantSlug + "/f/" + name, tenantId });
  }
  return client;
}
async function action(work) {
  if (busy) return;
  try { getClient(); } catch (error) { message(error.message, "error"); return; }
  busy = true; locked = true; controller = new AbortController(); renderControls();
  try { await work(controller.signal); }
  catch (error) {
    if (error instanceof UploadClientError) {
      if (error.requestId) elements.requestId.value = error.requestId;
      if (error.session) session = error.session;
      if (error.uploadId) elements.uploadId.value = error.uploadId;
      output({ error: { code: error.code, message: error.message, recoverable: error.recoverable, stage: error.stage }, requestId: elements.requestId.value, uploadId: elements.uploadId.value || null, session });
    } else output({ error: { message: error instanceof Error ? error.message : "操作未完成。" }, requestId: elements.requestId.value, uploadId: elements.uploadId.value || null });
    elements.badge.textContent = "需要检查"; elements.badge.className = "state-badge attention";
    message((error instanceof Error ? error.message : "操作未完成。") + " 请保留当前标识。", "error");
  } finally { busy = false; controller = null; renderControls(); }
}
elements.file.addEventListener("change", () => {
  const file = elements.file.files?.[0];
  elements.summary.textContent = file ? file.name + " · " + (file.size / 1024).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " KiB" : "尚未选择文件";
  renderControls();
});
elements.uploadId.addEventListener("input", renderControls);
elements.form.addEventListener("submit", (event) => {
  event.preventDefault();
  const file = elements.file.files?.[0]; if (!file) return;
  if (!elements.confirm.checked) { message("请先确认生产环境目标。", "error"); elements.confirm.focus(); return; }
  void action(async (signal) => {
    const result = await client.uploadFile(file, { requestId: elements.requestId.value.trim(), signal, onSession: remember, onStage: stage });
    output({ requestId: elements.requestId.value, uploadId: elements.uploadId.value, ...result });
    message("已在「" + elements.tenantSlug.value + " / " + elements.functionName.value + "」生产环境保存文件与业务引用。重复完成会核对并复用同一记录。", "success");
  });
});
elements.stop.addEventListener("click", () => { controller?.abort(); message("已请求停止本地传输。服务端结果可能仍在处理中，下一步请检查原会话。"); });
elements.check.addEventListener("click", () => void action(async (signal) => {
  stage("checking"); const value = await client.getUpload(elements.uploadId.value.trim(), { signal }); remember(value);
  elements.badge.textContent = statuses[value.status] ?? value.status; elements.badge.className = "state-badge " + (value.status === "ready" ? "ready" : "attention");
  message(value.status === "ready" ? "文件已可用。如尚未确认业务记录，可点击“重试完成并保存引用”。" : "原会话状态：" + (statuses[value.status] ?? value.status) + "。请按原会话继续或明确取消。");
}));
elements.complete.addEventListener("click", () => void action(async (signal) => {
  stage("completing"); const result = await client.completeUpload(elements.uploadId.value.trim(), { signal });
  stage("ready"); output({ requestId: elements.requestId.value, uploadId: elements.uploadId.value, ...result });
  message("已确认文件与业务引用。reused 表示复用了已存在的匹配记录。", "success");
}));
elements.cancel.addEventListener("click", () => {
  if (!window.confirm("取消「" + elements.tenantSlug.value + " / " + elements.functionName.value + "」生产环境中的未完成会话并清理其残留？已完成文件不能取消，须到文件管理页删除；已保存的业务 JSON 引用不会自动移除。")) return;
  void action(async (signal) => {
    const result = await client.cancelUpload(elements.uploadId.value.trim(), { signal }); output({ uploadId: elements.uploadId.value, ...result });
    elements.badge.textContent = result.deleted ? "已取消" : "等待清理"; elements.badge.className = "state-badge attention";
    message(result.deleted ? "服务端已确认取消并清理。若再次上传，请明确开始新的尝试。" : "取消请求已记录，但清理尚未确认。请稍后检查，必要时到文件管理页检查并清理。");
  });
});
elements.reset.addEventListener("click", () => {
  if (locked && !window.confirm("开始新尝试会清空页面中的原会话标识。请先复制结果，并确认原会话已完成或取消；新 requestId 可能创建另一个文件。")) return;
  client = null; session = null; locked = false; elements.file.value = ""; elements.summary.textContent = "尚未选择文件";
  elements.requestId.value = newRequestId(); elements.uploadId.value = ""; elements.confirm.checked = false;
  elements.badge.textContent = "等待操作"; elements.badge.className = "state-badge";
  document.querySelectorAll("[data-stage]").forEach((item) => item.classList.remove("active", "done"));
  output({ message: "新的尝试已准备好，尚未创建服务端会话。" }); message(elements.requestId.value ? "选择函数和文件，再确认生产环境后开始。" : "浏览器无法生成随机标识，请手工填写唯一的 requestId，再选择文件。"); renderControls();
});
elements.copy.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(elements.output.textContent); elements.copy.textContent = "已复制"; setTimeout(() => { elements.copy.textContent = "复制结果"; }, 1500); }
  catch { message("浏览器未允许复制，请选中下方文本手动复制。", "error"); }
});
window.addEventListener("beforeunload", (event) => { if (busy) { event.preventDefault(); event.returnValue = ""; } });
renderControls();
if (!elements.requestId.value) message("浏览器无法生成随机标识，请手工填写唯一的 requestId。可用字母、数字、下划线或连字符，最多 128 位。", "error");
