"use client";

import { Sidebar } from "@cloudflare/kumo/components/sidebar";
import type { ReactNode } from "react";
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
  FocusChangeIcon,
} from "./icons.tsx";

export default function AdminNav({
  fonts,
  children,
  selfHosted = false,
}: {
  fonts: string;
  children: ReactNode;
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
          ["/admin/benchmarks", "Benchmarks", FocusChangeIcon],
        ] as const)),
  ] as const;
  return (
    <Sidebar.Provider
      className={`lux-workspace admin-shell ${fonts}`}
      mobileBreakpoint={0}
      collapsible="none"
      style={{ "--sidebar-width": "calc(var(--u) * 13.5)" }}
    >
      <Sidebar
        className="lux-sidebar"
        role="navigation"
        aria-label="Admin tools"
      >
        <Sidebar.Header>
          <div className="frame-workspace">
            <div className="app-brand">
              <img src="/logo.png" width={36} height={36} alt="" />
              <span className="admin-wordmark">Lux</span>
              <span className="admin-brand-label">Admin</span>
            </div>
          </div>
        </Sidebar.Header>
        <Sidebar.Content>
          <Sidebar.Group>
            <Sidebar.Menu>
              {links.map(([href, label, Icon]) => (
                <Sidebar.MenuButton
                  key={href}
                  href={href}
                  icon={<Icon />}
                  active={path === href}
                  aria-current={path === href ? "page" : undefined}
                  tooltip={label}
                >
                  {label}
                </Sidebar.MenuButton>
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        </Sidebar.Content>
        <Sidebar.Footer>
          <Sidebar.MenuButton href="/" icon={<ArrowLeftIcon />}>
            Back to workspace
          </Sidebar.MenuButton>
        </Sidebar.Footer>
      </Sidebar>
      <nav className="admin-nav" aria-label="Admin tools">
        {links.slice(0, 4).map(([href, label, Icon]) => (
          <LinkButton
            key={href}
            href={href}
            variant="ghost"
            icon={<Icon />}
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
            {links.slice(4).map(([href, label, Icon]) => (
              <Menu.Item key={href} render={<a href={href} />} icon={<Icon />}>
                {label}
              </Menu.Item>
            ))}
            <Menu.Item render={<a href="/" />} icon={<ArrowLeftIcon />}>
              Back to workspace
            </Menu.Item>
          </Menu.Content>
        </Menu>
      </nav>
      {children}
    </Sidebar.Provider>
  );
}
