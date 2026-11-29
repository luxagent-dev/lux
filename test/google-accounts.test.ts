import test from "node:test";
import { providerAccountAcceptance } from "./provider-account-acceptance.ts";
test(
  "google key and model selection reach admission without OpenAI access",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  (t) => providerAccountAcceptance("google", t),
);
