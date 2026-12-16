import {
  BookOpen,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Layers2,
  Link2,
  LogOut,
  Menu,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { User } from "../api";
import { href, Page } from "../hooks/useRoute";

export function Brand() {
  return (
    <a
      className="cf-logo"
      href={href("home")}
      aria-label="CloudFn FreeSSL 首页"
    >
      <img className="cf-logo-mark" src="/brand/cloudfn-mark.svg" alt="" />
      <span className="cf-wordmark">
        CloudFn<span>FreeSSL</span>
      </span>
    </a>
  );
}
export function Header({
  page,
  user,
  menu,
  toggleMenu,
  login,
  logout,
}: {
  page: Page;
  user: User | null;
  menu: boolean;
  toggleMenu: () => void;
  login: () => void;
  logout: () => void;
}) {
  return (
    <header className="cf-header">
      <Brand />
      <nav className="cf-header-nav" aria-label="主导航">
        <a
          className={`cf-link ${page === "home" ? "active" : ""}`}
          href={href("home")}
        >
          首页
        </a>
        <a
          className={`cf-link ${["certificates", "detail", "apply", "credentials", "delegations", "admin"].includes(page) ? "active" : ""}`}
          href={href("certificates")}
        >
          证书管理
        </a>
        <a
          className={`cf-link ${page === "guide" ? "active" : ""}`}
          href={href("guide")}
        >
          使用指南
        </a>
      </nav>
      <div className="cf-mobile-header-actions">
        {user ? (
          <>
            <span className="cf-avatar" aria-hidden="true">
              {user.email.slice(0, 1).toUpperCase()}
            </span>
            <span className="cf-user-email">{user.email}</span>
            <button
              type="button"
              className="cf-close cf-desktop-logout"
              onClick={logout}
              aria-label="退出登录"
            >
              <LogOut size={18} />
            </button>
          </>
        ) : (
          <button
            className="cf-action cf-header-login"
            type="button"
            onClick={login}
          >
            登录 / 注册
          </button>
        )}
        <button
          type="button"
          className="cf-menu-button"
          onClick={toggleMenu}
          aria-label={menu ? "收起导航" : "展开导航"}
          aria-expanded={menu}
          aria-controls="mobile-navigation"
        >
          {menu ? <X size={19} /> : <Menu size={19} />}
        </button>
      </div>
    </header>
  );
}
export function Sidebar({
  page,
  user,
  menu,
}: {
  page: Page;
  user: User;
  menu: boolean;
}) {
  return (
    <aside
      id="mobile-navigation"
      className={`cf-sidebar ${menu ? "open" : ""}`}
      aria-label="工作台导航"
    >
      <div className="cf-nav-label">工作台</div>
      <a
        className={`cf-side-link ${["certificates", "detail"].includes(page) ? "active" : ""}`}
        href={href("certificates")}
      >
        <Layers2 size={18} />
        我的证书
      </a>
      <a
        className={`cf-side-link ${page === "apply" ? "active" : ""}`}
        href={href("apply")}
      >
        <Plus size={18} />
        申请证书
      </a>
      <div className="cf-nav-label spaced">域名验证</div>
      <a
        className={`cf-side-link ${page === "credentials" ? "active" : ""}`}
        href={href("credentials")}
      >
        <KeyRound size={18} />
        DNS API 授权
      </a>
      <a
        className={`cf-side-link ${page === "delegations" ? "active" : ""}`}
        href={href("delegations")}
      >
        <Link2 size={18} />
        CNAME 委托
      </a>
      <div className="cf-nav-label spaced">帮助与管理</div>
      <a className="cf-side-link" href={href("guide")}>
        <BookOpen size={18} />
        安装指南
      </a>
      {user.admin && (
        <a
          className={`cf-side-link ${page === "admin" ? "active" : ""}`}
          href={href("admin")}
        >
          <SlidersHorizontal size={18} />
          运维管理
        </a>
      )}
      <div className="cf-sidebar-note">
        <ShieldCheck size={18} />
        <p>续期后，请下载并安装新证书和配套私钥。</p>
      </div>
    </aside>
  );
}
export function MobileNavigation({
  login,
  logout,
  user,
  close,
}: {
  login: () => void;
  logout: () => void;
  user: User | null;
  close: () => void;
}) {
  return (
    <nav
      id="mobile-navigation"
      className="cf-mobile-nav"
      aria-label="手机导航"
      onClick={close}
    >
      <a href={href("home")}>首页</a>
      <a href={href("certificates")}>证书管理</a>
      <a href={href("guide")}>安装指南</a>
      <button type="button" onClick={user ? logout : login}>
        {user ? "退出登录" : "登录 / 注册"}
      </button>
    </nav>
  );
}
export function Breadcrumb({ title }: { title: string }) {
  return (
    <div className="cf-breadcrumb">
      <a href={href("certificates")}>工作台</a>
      <ChevronRight size={14} />
      <span>{title}</span>
    </div>
  );
}
export function Footer() {
  return (
    <footer className="cf-footer">
      <span>© {new Date().getFullYear()} CloudFn</span>
      <div className="cf-footer-links">
        <a href={href("guide")}>安装指南</a>
        <a href={href("privacy")}>隐私说明</a>
        <a href={href("terms")}>服务条款</a>
        <a href="https://www.cloudfn.cn" target="_blank" rel="noreferrer">
          CloudFn <ExternalLink size={13} />
        </a>
        <a href="https://beian.miit.gov.cn/" target="_blank" rel="noreferrer">
          粤ICP备2026157753号-2
        </a>
      </div>
    </footer>
  );
}
