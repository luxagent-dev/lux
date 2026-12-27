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
          <h2>
            <PublicLink
              href={href}
              className={`${LINK} flex min-h-11 items-center leading-6 lg:min-h-0`}
            >
              {title}
            </PublicLink>
          </h2>
          <p className="lg:mt-2">{summary}</p>
        </li>
      ))}
    </ul>
  );
}
