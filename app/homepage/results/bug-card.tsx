import type { ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { Segmented } from "../segmented.tsx";

export type Take = "before" | "after";

/** A bug: what it is, its replay with the steps beside it, and what came of it. */
export function BugCard({
  name,
  intro,
  stage,
  take,
  onTake,
  play,
  steps,
  step,
  onStep,
  children,
}: {
  name: string;
  /** What the bug is, above the replay. */
  intro: ReactNode;
  /** The replay itself. */
  stage: ReactNode;
  take: Take;
  onTake: (take: Take) => void;
  /** Left out when there is nothing to play. */
  play?: { action: string; playing: boolean; toggle: () => void };
  steps: string[];
  step: number;
  onStep: (step: number) => void;
  /** What came of it, below. */
  children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-[1.25rem] border border-line-strong bg-card">
      <div className="p-5 sm:p-8">{intro}</div>
      <div className="grid border-t border-line lg:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="flex items-center bg-[#111]">{stage}</div>
        <div className="border-t border-line p-4 sm:p-6 lg:border-l lg:border-t-0">
          <Segmented
            label={`Version of ${name}`}
            value={take}
            options={[
              ["before", "The bug"],
              ["after", "After the fix"],
            ]}
            onChange={onTake}
            className="w-full [&>button]:flex-1"
          />
          {play && (
            <button
              type="button"
              aria-label={`${play.action}: ${name}`}
              onClick={play.toggle}
              className="mt-2 flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-[0.625rem] border border-line-strong bg-[#111] font-ui text-[max(0.9375rem,13px)] font-medium text-ink transition-colors hover:bg-[#262626]"
            >
              <Icon
                name={play.playing ? "pause" : "play"}
                className="size-[1.25rem]"
              />
              {play.action}
            </button>
          )}
          <ol className="mt-4 flex flex-col gap-1">
            {steps.map((text, index) => {
              const on = index === step;
              const failing = take === "before" && index === steps.length - 1;
              return (
                <li key={text}>
                  <button
                    type="button"
                    aria-current={on ? "step" : undefined}
                    onClick={() => onStep(index)}
                    className={`grid min-h-[3.25rem] w-full cursor-pointer grid-cols-[1.5rem_minmax(0,1fr)] items-center rounded-[0.625rem] border px-3 py-1 text-left text-[max(0.9375rem,13px)] font-medium leading-5 transition-colors duration-200 ${
                      on
                        ? failing
                          ? "border-danger/50 bg-danger/[0.08] text-white"
                          : "border-white/[0.12] bg-white/[0.05] text-white"
                        : "border-transparent text-[#c4c4c2] hover:bg-white/[0.03]"
                    }`}
                  >
                    <span
                      className={`tabular-nums ${failing ? "text-danger" : "text-[#949494]"}`}
                    >
                      {index + 1}
                    </span>
                    {text}
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
      {children}
    </div>
  );
}
