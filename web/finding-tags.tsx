import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { CloseIcon } from "./icons.tsx";
import { ControlTooltip } from "./ui.tsx";
import {
  findingTag,
  MAX_FINDING_TAGS,
  hasFindingTag,
} from "../src/finding-tag-rules.ts";

export function FindingTagList({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  return (
    <ul className="finding-tags" aria-label="Tags">
      {tags.map((tag) => (
        <li key={tag} className="finding-tag">
          {tag}
        </li>
      ))}
    </ul>
  );
}

// Saving -> the draft clears on success and stays on failure, so a typed tag
// survives a failed request. The queue API owns validation and dedupe.
export function FindingTagsField({
  tags,
  save,
}: {
  tags: string[];
  save: (tags: string[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const commit = async (next: string[]) => {
    setSaving(true);
    const saved = await save(next);
    setSaving(false);
    return saved;
  };
  const add = async () => {
    if (saving) return;
    const tag = findingTag(draft);
    if (!tag) return;
    if (hasFindingTag(tags, tag)) {
      setDraft("");
      return;
    }
    if (await commit([...tags, tag])) setDraft("");
  };
  return (
    <div className="finding-tags-field">
      <span className="finding-tags-label" id="finding-tags-label">
        Tags
      </span>
      <div
        className="finding-tags-editor"
        role="group"
        aria-labelledby="finding-tags-label"
      >
        {tags.map((tag) => (
          <span key={tag} className="finding-tag">
            {tag}
            <ControlTooltip
              label={`Remove tag ${tag}`}
              portal
              placement="below"
            >
              <Button
                variant="ghost"
                shape="square"
                size="sm"
                className="finding-tag-remove"
                aria-label={`Remove tag ${tag}`}
                disabled={saving}
                icon={<CloseIcon size={12} />}
                onClick={() =>
                  void commit(tags.filter((value) => value !== tag))
                }
              />
            </ControlTooltip>
          </span>
        ))}
        {tags.length < MAX_FINDING_TAGS ? (
          <Input
            aria-label="Add tag"
            className="finding-tag-input"
            placeholder={tags.length ? "Add tag" : "Add a tag"}
            maxLength={40}
            value={draft}
            onValueChange={setDraft}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void add();
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
