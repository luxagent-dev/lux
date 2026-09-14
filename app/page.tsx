import { auth } from "@clerk/nextjs/server";
import { SignOutButton } from "@clerk/nextjs";
import { Dashboard } from "../web/app.tsx";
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
  return (
    <Dashboard
      accountAction={
        <SignOutButton>
          <button className="account-action">Sign out</button>
        </SignOutButton>
      }
    />
  );
}
