import { readFile } from "node:fs/promises";
import Script from "next/script";
import { auth } from "../auth";
export const dynamic = "force-dynamic";
export default async function Page() {
  const session = await auth();
  if (!session?.user?.id)
    return (
      <main>
        <h1>Lux</h1>
        <p>Run scoped software tests and inspect verified findings.</p>
        <a href="/api/auth/signin">Sign in with GitHub</a>
      </main>
    );
  const template = await readFile(`${process.cwd()}/web/index.html`, "utf8");
  const body = template
    .split("<body>")[1]!
    .split("</body>")[0]!
    .replace("Local workspace", "Your workspace");
  return (
    <>
      <div
        className="dashboard-root"
        dangerouslySetInnerHTML={{ __html: body }}
      />
      <Script src="/app.js" type="module" strategy="afterInteractive" />
      <a className="account-link" href="/api/auth/signout">
        Sign out
      </a>
    </>
  );
}
