# CloudFn 文档

| 文档 | 用途 |
| --- | --- |
| [工作区与代码迁移](architecture/monorepo.md) | 目录边界、依赖规则、迁移映射与兼容性 |
| [迁移验证历史记录](architecture/verification.md) | 目录迁移完成时的检查及范围，不代替后续官网版本验证 |
| [平台说明](../apps/platform/README.md) | 云函数、API、两种宿主、运行配置 |
| [平台官网与运行资料](platform/) | 文件上传、多租户、性能和并发资料 |
| [交互官网与真实云调用](../apps/website/README.md) | www.cloudfn.cn 首页、文档、云端／本地示例与服务配置 |
| [FreeSSL 应用与部署](../apps/freessl/README.md) | 独立 ACME 服务、DNS 授权、加密托管、自动续期、备份及监控 |
| [FreeSSL 验收记录](freessl/VERIFICATION.zh-CN.md) | 本地协议／隔离／浏览器验证结果与真实 DNS、SMTP、生产上线待办 |
| [第一版官网恢复](website/FIRST-VERSION-RESTORE.md) | 方案 A 品牌、恢复范围、真实调用路径及验收要求 |
| [官网部署](website/DEPLOYMENT.zh-CN.md) | 平台初始化、Node、Nginx、独立与联合 Docker 部署 |
| [2026-12-15 生产部署验收](website/PRODUCTION-20261215.zh-CN.md) | 实际上线版本、域名、真实调用、浏览器检查及回滚位置 |
| [官网备案展示](website/FILING-NOTES.zh-CN.md) | 真实主体、联系方式和备案信息的配置 |
| [公共协议包](../packages/contracts/README.md) | 共享类型与纯协议常量 |
| [上传 SDK](../packages/upload-client/README.md) | 独立 SDK 使用与构建 |
| [品牌包](../packages/brand/README.md) | 方案 A 品牌资源 |

平台历史资料中的功能版本号沿用原记录。本次调整目录和代码依赖，不改写历史压测结果，也不把历史结果视为新环境的容量承诺。
