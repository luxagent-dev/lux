import { auth } from "@clerk/nextjs/server";
import { SignOutButton } from "@clerk/nextjs";
import { Dashboard } from "../web/app.tsx";
import Homepage from "./homepage";
export const dynamic = "force-dynamic";
export default async function Page() {
  const { userId } = await auth();
  if (!userId) return <Homepage />;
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
