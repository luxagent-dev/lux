"use client";

import { usePathname } from "next/navigation";

const LINKS = [
  ["/admin", "Overview"],
  ["/admin/logs", "Logs"],
  ["/admin/limits", "Limits"],
] as const;

// A self-hosted server keeps its own accounts, so its owner manages people.
// The release checks of Lux itself only matter to the people who run luxagent.dev.
export default function AdminNav({
  selfHosted = false,
}: {
  selfHosted?: boolean;
}) {
  const path = usePathname();
  const links = [
    ...LINKS,
    ...(selfHosted
      ? ([["/admin/people", "People"]] as const)
      : ([
          ["/admin/accounts", "Accounts"],
          ["/admin/ci", "CI"],
          ["/admin/admins", "Admins"],
        ] as const)),
  ];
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
