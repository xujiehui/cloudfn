"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export default function Dialog({ title, description, children, footer, onClose, wide = false, busy = false }: { title: string; description?: string; children: ReactNode; footer?: ReactNode; onClose: () => void; wide?: boolean; busy?: boolean }) {
  const id = useId(); const panel = useRef<HTMLDivElement>(null); const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const nodes = () => Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]') ?? []);
    (panel.current?.querySelector<HTMLElement>("input, textarea") ?? nodes()[0] ?? panel.current)?.focus();
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) closeRef.current();
      if (event.key === "Tab") { const items = nodes(); if (!items.length) { event.preventDefault(); panel.current?.focus(); return; } if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); } else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); } }
    };
    document.addEventListener("keydown", listener); const old = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", listener); document.body.style.overflow = old; if (previous?.isConnected) previous.focus(); };
  }, [busy]);
  return <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}><div className={"modal " + (wide ? "wide" : "")} ref={panel} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
    <header className="modal-header"><div><h2 id={id}>{title}</h2>{description && <p>{description}</p>}</div><button className="icon-btn" aria-label="关闭弹窗" onClick={onClose} disabled={busy}><X size={19} /></button></header>
    <div className="modal-body">{children}</div>{footer && <footer className="modal-footer">{footer}</footer>}
  </div></div>;
}
