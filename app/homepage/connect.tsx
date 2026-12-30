import { Icon } from "./icons.tsx";
import { AgentLogos } from "./agent-logos.tsx";
import { connect } from "./content/site.ts";
import { Section, SectionHeading } from "./ui.tsx";

const LOGOS = "/integrations/homepage/";

/** The tools Lux connects to, and four that come next. */
export function Connect() {
  return (
    <Section id="connect" label={connect.label} wide>
      <SectionHeading heading={connect} layout="left" />
      {/* Safari only announces a list without markers when it has this role. */}
      <ul
        role="list"
        className="grid grid-cols-2 gap-y-9 lg:grid-cols-4 lg:gap-y-14"
      >
        {connect.tools.map(({ name, text, logo, soon, docs }) => {
          const content = (
            <>
              {logo ? (
                <img
                  src={`${LOGOS}${logo}.svg`}
                  alt=""
                  width={40}
                  height={40}
                  loading="lazy"
                  className={`connection-logo ${logo === "posthog" ? "connection-wide" : ""}`}
                />
              ) : (
                <AgentLogos
                  files={connect.agents.map(
                    (agent) => `${LOGOS}agents/${agent.logo}.svg`,
                  )}
                />
              )}
              <h3 className="connection-name">
                {name}
                {soon && (
                  <>
                    <span className="sr-only">, </span>
                    <span className="connection-soon">Coming soon</span>
                  </>
                )}
              </h3>
              <p className="connection-text">{text}</p>
            </>
          );
          return (
            <li key={name}>
              {soon ? (
                <div className="connection">{content}</div>
              ) : (
                <a
                  className="connection"
                  href={`https://docs.luxagent.dev${docs}`}
                >
                  {content}
                  <Icon name="out" className="connection-arrow" />
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
