import Link from "next/link";
import { LINK, TEXT } from "../components/look.ts";

export default function NotFound() {
  return (
    <main className="pb-20 pt-10 lg:pt-14">
      <h1
        id="content"
        tabIndex={-1}
        className="font-serif text-[2.375rem] leading-[1.06] text-ink outline-none sm:text-[3rem]"
      >
        There is no page here
      </h1>
      <p className={`mt-4 ${TEXT}`}>
        Search for it, or start from the{" "}
        <Link href="/" className={LINK}>
          overview
        </Link>
        .
      </p>
    </main>
  );
}
