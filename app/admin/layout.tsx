import type { ReactNode } from "react";
import { identityKind } from "../../src/identity.ts";
import { adminOwner } from "./access.ts";
import AdminNav from "../../web/admin-nav.tsx";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";

export default async function Layout({ children }: { children: ReactNode }) {
  if (!(await adminOwner()))
    return (
      <main className="admin-denied">
        <h1>Admin access required</h1>
        <a href="/">Back to Lux</a>
      </main>
    );
  return (
    <div className="admin-shell">
      <header className="admin-header">
        <a href="/">Lux</a>
        <span className="admin-title">Admin</span>
        <a href="/">Back to workspace</a>
      </header>
      <div className="admin-layout">
        <AdminNav selfHosted={identityKind() === "local"} />
        {children}
      </div>
    </div>
  );
}
