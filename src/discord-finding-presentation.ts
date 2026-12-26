import type { MessageLinks } from "./message-links.ts";
import { safeText } from "./discord-text.ts";
import { nativeExecution } from "./native-execution.ts";
import { runFinished } from "./run-transitions.ts";
import type { Finding, Run } from "./domain.ts";

const text = (content: string) => ({ type: 10, content });
const row = (components: object[]) => ({ type: 1, components });
const link = (label: string, url: string) => ({
  type: 2,
  style: 5,
  label,
  url,
});
const plain = (value: string, limit: number) => {
  const clean = safeText(value);
  const clipped =
    clean.length > limit
      ? clean.slice(0, limit - 1).replace(/\s+\S*$/, "") + "…"
      : clean;
  return clipped.replace(/([\\*_~|[\]])/g, "\\$1");
};

export function discordFindingCopy(value: string, limit = 900) {
  const parts = safeText(value).split(/(https?:\/\/[^\s<>]+)/g);
  let result = "";
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    let rendered: string;
    if (index % 2) {
      const raw = part.replace(/[.,;!?)\]]+$/, "");
      try {
        const url = new URL(raw);
        if (url.username || url.password) rendered = "[private link]";
        else {
          const field = url.hash.match(/^#([a-z]+)_object-(.+)$/);
          const label = field
            ? field[1]![0]!.toUpperCase() +
              field[1]!.slice(1) +
              "." +
              field[2]!.replaceAll("-", ".")
            : url.hostname +
              (url.pathname === "/"
                ? ""
                : "/" + url.pathname.split("/").filter(Boolean).at(-1));
          rendered =
            `[${plain(label, 80)}](${url.href.replaceAll("(", "%28").replaceAll(")", "%29")})` +
            plain(part.slice(raw.length), 10);
        }
      } catch {
        rendered = plain(part, limit);
      }
    } else rendered = plain(part, limit);
    const remaining = limit - result.length;
    if (rendered.length > remaining) {
      if (index % 2) result = result.trimEnd().slice(0, limit - 1) + "…";
      else
        result +=
          rendered.slice(0, Math.max(0, remaining - 1)).replace(/\s+\S*$/, "") +
          "…";
      break;
    }
    result += rendered;
  }
  return result;
}

type PresentationFinding = Pick<
  Finding,
  | "id"
  | "duplicateOf"
  | "title"
  | "impact"
  | "steps"
  | "actual"
  | "expected"
  | "suggestedFix"
  | "status"
>;
export function renderDiscordFindingSummary(
  finding: PresentationFinding,
  targetOrigin: string,
  origin: string,
  options: { links?: MessageLinks; preview?: boolean; mentionId?: string } = {},
) {
  const mention =
    options.mentionId &&
    /^\d{15,22}$/.test(options.mentionId) &&
    !options.preview
      ? options.mentionId
      : undefined;
  return {
    flags: 1 << 15,
    components: [
      text(
        `${mention ? `<@${mention}>\n` : ""}${options.preview ? "Design preview\n\n" : ""}${new URL(targetOrigin).hostname}\n\n**${plain(finding.title.replace(/\s+/g, " "), 180)}**${finding.impact ? "\n\n" + plain(finding.impact, 180) : ""}`,
      ),
      row([
        link(
          "View evidence",
          options.links?.url("finding", finding.duplicateOf || finding.id) ??
            `${origin.replace(/\/$/, "")}/#finding/${finding.duplicateOf || finding.id}`,
        ),
      ]),
    ],
    allowed_mentions: {
      parse: [] as string[],
      ...(mention ? { users: [mention] } : {}),
    },
  };
}
export function renderDiscordFinding(
  finding: Finding,
  run: Run,
  origin: string,
  part: "summary" | "detail",
  options: {
    links?: MessageLinks;
    preview?: boolean;
    mentionId?: string;
    imageName?: string;
  } = {},
) {
  const base = origin.replace(/\/$/, "");
  const evidenceUrl =
    options.links?.url("finding", finding.duplicateOf || finding.id) ??
    `${base}/#finding/${finding.duplicateOf || finding.id}`;
  const preview = options.preview ? "Design preview\n\n" : "";
  const components: object[] = [];
  if (part === "summary")
    return renderDiscordFindingSummary(
      finding,
      run.snapshot.project.origin,
      origin,
      options,
    );
  components.push(
    text(
      `${preview}**Reproduce**\n${discordFindingCopy(finding.steps || "Open the saved reproduction in Lux.", 1000).replace(/ (?=\d+\.\s)/g, "\n")}\n\n**Actual**\n${discordFindingCopy(finding.actual, 450)}\n\n**Expected**\n${discordFindingCopy(finding.expected, 450)}`,
    ),
  );
  if (options.imageName)
    components.push({
      type: 12,
      items: [
        {
          media: { url: "attachment://" + options.imageName },
          description: "Recorded browser evidence",
        },
      ],
    });
  components.push(row([link("View evidence", evidenceUrl)]));
  if (finding.suggestedFix)
    components.push(
      text(
        "**Suggested fix**\n" + discordFindingCopy(finding.suggestedFix, 650),
      ),
    );
  const canVerify =
    runFinished(run) &&
    run.state !== "failed" &&
    !run.uncertainWrite &&
    (finding.status === "confirmed" ||
      (finding.status === "suspected" && nativeExecution(run)));
  components.push(
    row([
      ...(canVerify
        ? [
            {
              type: 2,
              style: 1,
              label: "Verify fix",
              custom_id: `lux:verify-fix:${finding.duplicateOf || finding.id}`,
              disabled: !!options.preview,
            },
          ]
        : []),
      link(
        "Open in Lux",
        options.links?.url("run", run.id) ?? `${base}/#run/${run.id}`,
      ),
    ]),
  );
  return {
    flags: 1 << 15,
    components,
    allowed_mentions: {
      parse: [] as string[],
    },
  };
}
