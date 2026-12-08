"use client";

import { usePathname } from "next/navigation";

const LINKS = [
  ["/admin", "Overview"],
  ["/admin/logs", "Logs"],
] as const;

// A self-hosted server keeps its own accounts, so its owner manages people.
export default function AdminNav({ people = false }: { people?: boolean }) {
  const path = usePathname();
  const links = people
    ? [...LINKS, ["/admin/people", "People"] as const]
    : LINKS;
  return (
    <nav aria-label="Admin tools">
      {links.map(([href, label]) => (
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
