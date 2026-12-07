"use client";

import { usePathname } from "next/navigation";

const LINKS = [
  ["/admin", "Overview"],
  ["/admin/logs", "Logs"],
] as const;

export default function AdminNav() {
  const path = usePathname();
  return (
    <nav aria-label="Admin tools">
      {LINKS.map(([href, label]) => (
        <a
          key={href}
          href={href}
          aria-current={path === href ? "page" : undefined}
        >
          {label}
        </a>
      ))}
    </nav>
  );
}
