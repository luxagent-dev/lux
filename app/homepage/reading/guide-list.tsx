import { PublicLink } from "../action-link.tsx";
import { LINK, MEASURE, TEXT } from "./prose.tsx";

export function GuideList({
  guides,
}: {
  guides: { href: string; title: string; summary: string }[];
}) {
  return (
    <ul className={`${MEASURE} ${TEXT} mt-10 divide-y divide-line lg:mt-14`}>
      {guides.map(({ href, title, summary }) => (
        <li key={href} className="py-6 first:pt-0 last:pb-0">
          <div className="relative flex min-h-11 w-fit items-center lg:min-h-0">
            <PublicLink
              href={href}
              className={`${LINK} leading-6 after:absolute after:inset-0`}
            >
              {title}
            </PublicLink>
          </div>
          <p className="mt-2">{summary}</p>
        </li>
      ))}
    </ul>
  );
}
