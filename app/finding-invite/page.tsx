import { requireIdentity } from "../identity";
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
  await requireIdentity(destination);
  redirect(destination);
}
