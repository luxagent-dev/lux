import { pageMetadata, readPage, slug, split } from "../../content";
import styles from "../../evidence.module.css";
import { Prose } from "../../prose";
import { Replay, type Frame } from "../../replay";
import { SitePage } from "../../site-frame";

export const metadata = pageMetadata("bugs");

// Each step is a line of text, then its picture. The picture's title says where
// the pointer goes next and what to look at, in percentages of the picture.
function frames(markdown: string): Frame[] {
  const steps = [
    ...markdown.matchAll(/^\d+\. (.+)\n\n +!\[(.+)\]\((\S+)(?: "(.+)")?\)$/gm),
  ];
  if (!steps.length) throw new Error("A replay is missing its steps.");
  return steps.map(([, text, alt, image, places = ""]) => {
    const place = (name: string) =>
      new RegExp(`${name} ([\\d. ]+)`)
        .exec(places)?.[1]!
        .trim()
        .split(" ")
        .map(Number);
    return {
      text: text!,
      alt: alt!,
      image: image!,
      pointer: place("pointer") as Frame["pointer"],
      mark: place("mark") as Frame["mark"],
    };
  });
}

export default function BugsPage() {
  const page = readPage("bugs");
  return (
    <SitePage>
      <main className={styles.page}>
        <header className={styles.head}>
          <h1>{page.title}</h1>
          <Prose className={styles.lead}>{page.intro}</Prose>
        </header>
        {page.sections.map((bug) => {
          const [app, title] = bug.title.split(": ") as [string, string];
          const [intro, parts] = split(bug.body, "### ");
          const part = (name: string) => {
            const found = parts.find((item) => item.title === name);
            if (!found) throw new Error(`${app} needs a "${name}" part.`);
            return found.body;
          };
          return (
            <section key={app} id={slug(app)} className={styles.bug}>
              <Replay
                name={app}
                before={frames(part("The bug"))}
                after={frames(part("After the fix"))}
              >
                <h2>{title}</h2>
                <p>{intro}</p>
                <p className={styles.quiet}>{app}</p>
              </Replay>
              <div className={styles.outcome}>
                {["Expected", "What Lux saw", "The fix"].map((name) => (
                  <div key={name}>
                    <h3>{name}</h3>
                    <Prose className={styles.linked}>{part(name)}</Prose>
                  </div>
                ))}
              </div>
            </section>
          );
        })}
      </main>
    </SitePage>
  );
}
