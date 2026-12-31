"use client";

import { usePathname } from "next/navigation";
import { LinkButton, Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import {
  ViewsIcon,
  ListIcon,
  SettingsIcon,
  AppIcon,
  ActivityIcon,
  AdminIcon,
  ArrowLeftIcon,
  MoreIcon,
} from "./icons.tsx";

export default function AdminNav({
  selfHosted = false,
}: {
  selfHosted?: boolean;
}) {
  const path = usePathname();
  const links = [
    ["/admin", "Overview", ViewsIcon],
    ["/admin/logs", "Logs", ListIcon],
    ["/admin/limits", "Limits", SettingsIcon],
    ...(selfHosted
      ? ([["/admin/people", "People", AdminIcon]] as const)
      : ([
          ["/admin/accounts", "Accounts", AppIcon],
          ["/admin/ci", "CI", ActivityIcon],
          ["/admin/admins", "Admins", AdminIcon],
        ] as const)),
    ["/", "Back to workspace", ArrowLeftIcon],
  ] as const;
  return (
    <nav className="admin-nav" aria-label="Admin tools">
      <div className="admin-brand">
        <img src="/brand/lux-logo-white.png" width="28" height="28" alt="" />
        Lux <span>Admin</span>
      </div>
      {links.map(([href, label, Icon], i) => (
        <LinkButton
          key={href}
          href={href}
          variant="ghost"
          icon={<Icon />}
          className={i >= 4 || href === "/" ? "admin-extra" : undefined}
          aria-current={path === href ? "page" : undefined}
        >
          {label}
        </LinkButton>
      ))}
      <Menu>
        <Menu.Trigger
          render={
            <Button
              variant="ghost"
              className="admin-more"
              icon={<MoreIcon />}
              aria-current={
                links.slice(4).some(([href]) => href === path)
                  ? "page"
                  : undefined
              }
            >
              More
            </Button>
          }
        />
        <Menu.Content side="top" align="end">
          {links
            .filter(([href], i) => i >= 4 || href === "/")
            .map(([href, label, Icon]) => (
              <Menu.Item key={href} render={<a href={href} />} icon={<Icon />}>
                {label}
              </Menu.Item>
            ))}
        </Menu.Content>
      </Menu>
    </nav>
  );
}
