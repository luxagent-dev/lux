import { readFile } from "node:fs/promises";
import Script from "next/script";
import { auth } from "@clerk/nextjs/server";
import { SignOutButton } from "@clerk/nextjs";
export const dynamic = "force-dynamic";
export default async function Page() {
  const { userId } = await auth();
  if (!userId)
    return (
      <main>
        <h1>Lux</h1>
        <p>Run scoped software tests and inspect verified findings.</p>
        <p>
          <a href="/sign-in">Sign in</a> or{" "}
          <a href="/sign-up">Create an account</a>
        </p>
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
      <div className="account-link">
        <SignOutButton>
          <button className="quiet">Sign out</button>
        </SignOutButton>
      </div>
    </>
  );
}
