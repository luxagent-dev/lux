import { SignUp } from "@clerk/nextjs";
import AuthPage, { authAppearance } from "../../auth-page";

export const metadata = { title: "Create a Lux account" };

export default function Page() {
  return (
    <AuthPage>
      <SignUp appearance={authAppearance} />
    </AuthPage>
  );
}
