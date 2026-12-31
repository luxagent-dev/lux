import type { ReactNode } from "react";
import { identityKind } from "../../src/identity.ts";
import { adminOwner } from "./access.ts";
import { typefaces } from "../homepage/fonts/typefaces.ts";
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
    <AdminNav fonts={typefaces} selfHosted={identityKind() === "local"}>
      {children}
    </AdminNav>
  );
}
