import { useSyncExternalStore } from "react";

export type Page =
  | "home"
  | "apply"
  | "certificates"
  | "detail"
  | "credentials"
  | "delegations"
  | "guide"
  | "privacy"
  | "terms"
  | "admin"
  | "notfound";
export type DetailTab = "overview" | "dns" | "tasks" | "versions";
export type Route = { page: Page; id?: string; tab?: DetailTab };
export function href(page: Page, id?: string, tab?: DetailTab) {
  if (page === "home") return "#/";
  if (page === "detail")
    return `#/certificates/${encodeURIComponent(id || "")}${tab ? "/" + tab : ""}`;
  if (page === "credentials" || page === "delegations") return `#/dns/${page}`;
  return `#/${page}`;
}
function readRoute(hash: string): Route {
  const path = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (!path.length) return { page: "home" };
  if (path[0] === "certificates" && path[1] && path.length <= 3) {
    try {
      const id = decodeURIComponent(path[1]);
      const tab = path[2] as DetailTab | undefined;
      if (tab && !["overview", "dns", "tasks", "versions"].includes(tab))
        return { page: "notfound" };
      return { page: "detail", id, tab };
    } catch {
      return { page: "notfound" };
    }
  }
  if (
    path.length === 2 &&
    path[0] === "dns" &&
    ["credentials", "delegations"].includes(path[1])
  )
    return { page: path[1] as Page };
  if (
    path.length === 1 &&
    ["apply", "certificates", "guide", "privacy", "terms", "admin"].includes(
      path[0],
    )
  )
    return { page: path[0] as Page };
  return { page: "notfound" };
}
function subscribe(listener: () => void) {
  function changed() {
    listener();
    window.scrollTo({ top: 0 });
  }
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}
export function useRoute() {
  const hash = useSyncExternalStore(
    subscribe,
    () => location.hash,
    () => "#/",
  );
  return readRoute(hash);
}
export function navigate(page: Page, id?: string, tab?: DetailTab) {
  location.hash = href(page, id, tab);
}
