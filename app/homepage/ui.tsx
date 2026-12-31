import type { ReactNode } from "react";
import { PublicLink } from "./action-link.tsx";
import type { Heading } from "./content/types.ts";
import { Icon } from "./icons.tsx";

/** The Lux drawing from luxagent.dev. */
export function LogoMark({ size = 30 }: { size?: number }) {
  return (
    <img
      src="/landing/logo.png"
      alt=""
      width={88}
      height={65}
      className="shrink-0"
      style={{ width: `${size / 16}rem`, height: "auto" }}
    />
  );
}

export function Container({
  children,
  wide,
  className = "",
}: {
  children: ReactNode;
  /** As wide as the sections of the homepage, which share their edges. */
  wide?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`${wide ? "wide" : "mx-auto w-full max-w-[78rem] px-5 sm:px-6"} ${className}`}
    >
      {children}
    </div>
  );
}

export function Section({
  id,
  label,
  wide,
  className = "",
  children,
}: {
  id?: string;
  label: string;
  wide?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-label={label}
      className={`border-t border-[#1b1b1b] py-20 lg:py-[7.5rem] ${className}`}
    >
      <Container wide={wide}>{children}</Container>
    </section>
  );
}

const HEADINGS = {
  /** Heading on the left, its text beside it. */
  split: {
    box: "grid items-end gap-5 lg:grid-cols-[minmax(0,1fr)_25rem] lg:gap-10",
    title: "lg:max-w-[40rem]",
    text: "max-w-[27.5rem]",
  },
  left: {
    box: "flex flex-col gap-4",
    title: "max-w-[44rem]",
    text: "max-w-[34rem]",
  },
  center: {
    box: "flex flex-col items-center gap-4 text-center",
    title: "max-w-[46rem]",
    text: "max-w-[38rem]",
  },
};

export function SectionHeading({
  heading: { title, rest, text },
  layout,
  id,
  className = "mb-10 lg:mb-14",
}: {
  heading: Heading;
  layout: keyof typeof HEADINGS;
  /** Makes the heading a place a link can go to. */
  id?: string;
  className?: string;
}) {
  const look = HEADINGS[layout];
  return (
    <div className={`${look.box} ${className}`}>
      <h2
        id={id}
        tabIndex={id ? -1 : undefined}
        className={`serif scroll-mt-28 whitespace-pre-line text-[2.375rem] leading-[1.06] text-ink outline-none sm:text-[3rem] lg:text-[3.5rem] ${look.title}`}
      >
        {title}
        {rest && <span className="text-[#6e6e6e]"> {rest}</span>}
      </h2>
      {text && (
        <p
          className={`text-[1.125rem] font-medium leading-[1.75rem] text-muted lg:text-[1.25rem] lg:leading-[1.875rem] ${look.text}`}
        >
          {text}
        </p>
      )}
    </div>
  );
}

export function PillButton({
  href,
  variant = "cream",
  newTab = false,
  chevron = false,
  className = "",
  children,
}: {
  /** Without one it is a button that goes nowhere yet. */
  href?: string;
  /** "outline" is for the second button of the hero, over the picture behind it. */
  variant?: "cream" | "dark" | "outline";
  newTab?: boolean;
  chevron?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const look =
    variant === "cream"
      ? "bg-cream text-[#141414] hover:bg-white hover:shadow-[0_0_2.5rem_rgb(243_239_230/0.18)]"
      : variant === "outline"
        ? "border border-white/[0.1] bg-page/60 text-ink hover:border-white/[0.2] hover:bg-white/[0.05]"
        : "border border-[#343434] bg-[#181818] text-ink hover:border-[#4a4a4a] hover:bg-[#222]";
  const props = {
    className: `group inline-flex h-[3.75rem] cursor-pointer items-center justify-center gap-[0.5rem] rounded-full text-[1.125rem] font-medium leading-none transition duration-200 active:scale-[0.97] ${look} ${className}`,
    children: (
      <>
        {children}
        {chevron && (
          <Icon
            name="chevron"
            className="size-[1.25rem] transition-transform duration-200 group-hover:translate-x-1"
            stroke={1.8}
          />
        )}
      </>
    ),
  };
  return href ? (
    <PublicLink
      href={href}
      {...(newTab && { target: "_blank", rel: "noopener" })}
      {...props}
    />
  ) : (
    <button type="button" {...props} />
  );
}

/**
 * Headline text with fixed line breaks. `flow` keeps them on desktop only; below that the lines
 * balance themselves. The last two words are marked, so that landing.css can keep them together.
 */
export function Lines({ text, flow }: { text: string[]; flow?: boolean }) {
  return text.map((line, i) => {
    const end = line.split(" ").slice(-2).join(" ");
    return (
      <span key={i} className={flow ? "lg:block" : "block"}>
        {flow && i === text.length - 1 ? (
          <>
            {line.slice(0, -end.length)}
            <span className="lines-end">{end}</span>
          </>
        ) : (
          line
        )}{" "}
      </span>
    );
  });
}
