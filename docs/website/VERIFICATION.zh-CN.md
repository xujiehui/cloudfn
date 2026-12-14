# 官网迁移验证记录

核对日期：2026-12-14。

## 本次工作区迁移已验证

- 根工作区安装完成后，`pnpm --filter @cloudfn/website build` 成功生成六个静态页面、站点地图和 robots.txt。
- `pnpm --filter @cloudfn/website check` 通过：内部链接、锚点、本地资源、模板替换、页面结构、脚本语法及空备案配置行为正常。
- 迁移后生成的 **23 个静态发布文件与此前独立官网 v1.0.0 逐字节一致**，包括 HTML、CSS、JavaScript、品牌资源、robots.txt 和 sitemap.xml。迁移没有改变公开页面或资源 URL。
- 平台与官网原有的 **13 个品牌文件逐字节一致**，现已统一为 `packages/brand/assets/` 的作者源。
- `pnpm --filter @cloudfn/brand check` 通过：资源清单、普通文件、非空内容及 SVG 内联脚本/远程资源检查正常。
- 官网检查脚本新增了发布品牌文件与共享包的逐文件内容比对，防止生成副本漂移。
- `node apps/website/scripts/build.mjs --strict --validate-only` 按预期退出 1，仅报告原本缺少的 `operator.name` 与 `operator.email`。域名仍为 `https://cloudfn.cn`，备案配置未修改。
- 官网 Compose YAML 可以解析，构建上下文解析为仓库根；Dockerfile 与专属忽略文件的资源路径已核对。
- 官网与品牌包 README 中的相对文档链接均指向现存文件。

## 此前页面检查记录

2026-12-12 的独立静态官网曾检查约 1348px 内容宽度的桌面首页，以及 375px 内容宽度的首页、文档和关于页面；当时未发现页面横向溢出，移动菜单、文档跳转、FAQ 和代码复制均正常。

本次迁移没有重复浏览器检查，使用完整静态产物的逐字节一致性核对来确认页面与资源未变。

## 实际部署仍需核验

当前开发环境没有可用的 Nginx 或 Docker 可执行程序，因此没有运行 `nginx -t` 或启动容器。部署时应在实际服务器检查配置加载、HTTPS、HTTP 状态码、缓存和响应头。

本次没有修改 DNS、申请证书、部署到真实域名或提交备案申请。网站主办者与公开联系邮箱仍需填写；取得真实备案编号后按官方材料配置。

填写资料后，从仓库根运行 `pnpm --filter @cloudfn/website release`，上传 `apps/website/dist/` 的内容。源码中的资料检查属于本项目发布流程，不代表主管机关的全部备案条件。
