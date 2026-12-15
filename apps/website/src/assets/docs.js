import { articles } from "./docs-data.js";
import { renderArticleBody } from "./docs-render.js";

const byId = new Map(articles.map(article => [article.id, article]));
const nav = document.getElementById("doc-nav");
const articleElement = document.getElementById("doc-article");
const sidebar = document.getElementById("docs-sidebar");
const menu = document.getElementById("doc-menu");
const search = document.getElementById("doc-search");
const feedback = document.getElementById("doc-search-feedback");
let currentId = "quickstart";
let toastTimer;
const plain = (value) => { const node = document.createElement("div"); node.innerHTML = value; return node.textContent || ""; };
const searchText = new Map(articles.map(article => [article.id, (article.title + " " + article.description + " " + article.sections.map(s => s.title + " " + plain(s.body)).join(" ")).toLocaleLowerCase()]));
function showToast(message) {
 const toast = document.getElementById("doc-toast");
 toast.textContent = message;
 toast.classList.add("is-visible");
 clearTimeout(toastTimer);
 toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2200);
}
function setMenu(open) {
 sidebar.classList.toggle("is-open", open);
 menu.setAttribute("aria-expanded", String(open));
}
function renderNav() {
 const query = search.value.trim().toLocaleLowerCase();
 const matches = articles.filter(article => !query || searchText.get(article.id).includes(query));
 nav.replaceChildren();
 matches.forEach(article => {
  const anchor = document.createElement("a");
  anchor.href = "/docs.html?article=" + article.id;
  anchor.dataset.article = article.id;
  anchor.className = "doc-nav-item" + (currentId === article.id ? " is-active" : "");
  if (currentId === article.id) anchor.setAttribute("aria-current", "page");
  const icon = document.createElement("span"); icon.className = "doc-nav-icon"; icon.setAttribute("aria-hidden", "true"); icon.textContent = article.icon;
  const label = document.createElement("span"); label.textContent = article.title;
  anchor.append(icon, label); nav.append(anchor);
 });
 feedback.textContent = query ? (matches.length ? "找到 " + matches.length + " 篇相关文档" : "没有匹配内容，试试“上传”“API”或“部署”。") : "";
}
function pageLink(article, label) {
 if (!article) return '<span aria-hidden="true"></span>';
 return '<a class="doc-page-link" data-article="' + article.id + '" href="/docs.html?article=' + article.id + '"><span>' + label + '</span><strong>' + article.title + '</strong></a>';
}
function renderArticle(id, focus) {
 const article = byId.get(id) || articles[0];
 currentId = article.id;
 document.title = article.title + " · CloudFn Lite 文档";
 document.querySelector('meta[name="description"]').setAttribute("content", article.description + " CloudFn Lite v0.7.0 开发文档。");
 document.getElementById("doc-breadcrumb-title").textContent = article.title;
 articleElement.innerHTML = renderArticleBody(article);
 document.getElementById("doc-toc-nav").innerHTML = article.sections.map(section => '<a href="#' + article.id + '-' + section.id + '">' + section.title + '</a>').join("");
 const index = articles.indexOf(article);
 document.getElementById("doc-pagination").innerHTML = pageLink(articles[index - 1], "上一篇") + pageLink(articles[index + 1], "下一篇");
 renderNav(); setMenu(false);
 if (focus) { document.getElementById("doc-main").focus({preventScroll:true}); window.scrollTo({top:0,behavior:"instant"}); }
}
function routeId() { return new URL(location.href).searchParams.get("article") || "quickstart"; }
document.addEventListener("click", async event => {
 const route = event.target.closest("a[data-article]");
 if (route && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
  event.preventDefault();
  const id = route.dataset.article;
  history.pushState({article:id}, "", "/docs.html?article=" + id);
  renderArticle(id, true);
  return;
 }
 const copy = event.target.closest(".doc-copy");
 if (copy) {
  const content = copy.closest(".doc-code").querySelector("code").textContent;
  try {
   if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(content);
   else {
    const area = document.createElement("textarea"); area.value = content; area.className = "copy-fallback"; area.setAttribute("readonly", ""); document.body.append(area); area.select();
    const success = document.execCommand("copy"); area.remove(); if (!success) throw new Error("copy unavailable"); copy.focus();
   }
   copy.textContent = "已复制"; showToast("代码已复制"); setTimeout(() => { if (copy.isConnected) copy.textContent = "复制代码"; }, 2000);
  } catch { showToast("复制不可用，请选中代码手动复制"); }
 }
});
menu.addEventListener("click", () => setMenu(menu.getAttribute("aria-expanded") !== "true"));
search.addEventListener("input", renderNav);
document.addEventListener("keydown", event => {
 if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); if (window.matchMedia("(max-width:760px)").matches) setMenu(true); search.focus(); }
 if (event.key === "Escape" && sidebar.classList.contains("is-open")) { setMenu(false); menu.focus(); }
});
window.addEventListener("popstate", () => renderArticle(routeId(), true));
window.matchMedia("(max-width:760px)").addEventListener("change", () => setMenu(false));
renderArticle(routeId(), false);
if (location.hash) requestAnimationFrame(() => { const target = document.getElementById(decodeURIComponent(location.hash.slice(1))); if (target) target.scrollIntoView(); });
