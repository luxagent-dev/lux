import { SignIn } from "@clerk/nextjs";
import AuthPage, { authAppearance } from "../../auth-page";

export const metadata = { title: "Sign in to Lux" };

export default function Page() {
  return (
    <AuthPage>
      <SignIn appearance={authAppearance} />
    </AuthPage>
  );
}
