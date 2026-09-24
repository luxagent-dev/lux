import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function FindingInvitePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{30,100}$/.test(token))
    redirect("/");
  const destination = `/?findingInvite=${encodeURIComponent(token)}#findings`;
  if ((await auth()).userId) redirect(destination);
  redirect(`/sign-in?redirect_url=${encodeURIComponent(destination)}`);
}
