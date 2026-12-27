import type { Section } from "../../content.ts";
import { Icon, type IconName } from "../icons.tsx";
import { Prose } from "./prose.tsx";

/** A chat between a person, their agent, and Lux, in order. */
export function SessionLog({ turns }: { turns: Section[] }) {
  return (
    <ol className="mt-6 max-w-[44rem] overflow-hidden rounded-[1.25rem] border border-line-strong bg-card">
      {turns.map(({ title, body }) => {
        const tool = title.startsWith("lux_");
        const you = title === "You";
        const icon: IconName = you ? "user" : tool ? "plug" : "check";
        return (
          <li
            key={title}
            aria-label={you ? title : undefined}
            className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-4 border-t border-line p-5 first:border-t-0 sm:p-6"
          >
            <span className="flex h-6 items-center">
              <Icon
                name={icon}
                className={`size-[1.25rem] ${icon === "check" ? "text-success" : "text-[#858585]"}`}
              />
            </span>
            <div>
              {!you && (
                <h3
                  className={
                    tool
                      ? "font-mono text-[max(0.9375rem,13px)] leading-6 text-[#a4a4a2] [overflow-wrap:anywhere]"
                      : "text-[1.0625rem] font-[650] leading-6 text-ink"
                  }
                >
                  {title}
                </h3>
              )}
              <Prose
                className={`text-[1.0625rem] leading-[1.625rem] ${you ? "font-medium text-ink [&>p]:mt-0" : "text-[#c4c4c2] [&>*]:mt-3"}`}
              >
                {body}
              </Prose>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
