import { Choice } from "../../../choice";
import { pageMetadata, readPage, section, split } from "../../../content";
import styles from "../../../evidence.module.css";
import { GuidePage } from "../../../guide-page";
import { Prose } from "../../../prose";

export const metadata = pageMetadata("guides/claude-code-and-codex");

export default function AgentGuidePage() {
  const page = readPage("guides/claude-code-and-codex");
  const [, clients] = split(section(page, "Connect"), "### ");
  const [intro, turns] = split(section(page, "A real session"), "### ");
  return (
    <GuidePage
      page={page}
      demos={{
        Connect: (
          <>
            <Prose>## Connect</Prose>
            <Choice
              label="Your agent"
              options={clients.map(({ title, body }) => ({
                title,
                body: <Prose>{body}</Prose>,
              }))}
            />
          </>
        ),
        "A real session": (
          <>
            <Prose>{`## A real session\n\n${intro}`}</Prose>
            <ol className={styles.session}>
              {turns.map(({ title, body }) => {
                const tool = title.startsWith("lux_");
                const you = title === "You";
                return (
                  <li
                    key={title}
                    aria-label={you ? title : undefined}
                    data-turn={tool ? "tool" : you ? "you" : "result"}
                  >
                    {!you && <h3>{tool ? <code>{title}</code> : title}</h3>}
                    <Prose>{body}</Prose>
                  </li>
                );
              })}
            </ol>
          </>
        ),
      }}
    />
  );
}
