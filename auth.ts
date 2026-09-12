import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";

export const { handlers, auth } = NextAuth({
  providers: [GitHub],
  session: { strategy: "jwt", maxAge: 86400 },
  callbacks: {
    jwt({ token, account }) {
      if (account?.provider === "github")
        token.sub = `github:${account.providerAccountId}`;
      return token;
    },
    session({ session, token }) {
      if (session.user && token.sub) session.user.id = token.sub;
      return session;
    },
  },
});
