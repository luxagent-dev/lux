import { Choice } from "../../../homepage/reading/choice";
import { pageMetadata, readPage, section, split } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";
import { Prose } from "../../../homepage/reading/prose";
import { SessionLog } from "../../../homepage/reading/session-log";

export const metadata = pageMetadata("guides/claude-code-and-codex");

export default function AgentGuidePage() {
  const page = readPage("guides/claude-code-and-codex");
  const [setup, clients] = split(section(page, "Connect"), "### ");
  const [intro, turns] = split(section(page, "A real session"), "### ");
  return (
    <GuidePage
      path="guides/claude-code-and-codex"
      page={page}
      demos={{
        Connect: (
          <>
            <Prose>{`## Connect\n\n${setup}`}</Prose>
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
            <SessionLog turns={turns} />
          </>
        ),
      }}
    />
  );
}
