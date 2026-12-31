import { useState } from "react";
import { Input } from "./arc/field.tsx";
import { Button } from "./arc/button.tsx";

export function JiraRecovery({
  busy,
  link,
}: {
  busy: boolean;
  link: (key: string) => void;
}) {
  const [key, setKey] = useState("");
  return (
    <form
      className="issue-contents"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && key.trim()) link(key.trim());
      }}
    >
      <p className="hint">
        Check Jira for the original issue. If you confirm it wasn’t created,
        file it in the same space and enter its key.
      </p>
      <Input
        label="Jira issue key"
        placeholder="WEB-123"
        busy={busy}
        required
        maxLength={40}
        value={key}
        onValueChange={setKey}
      />
      <Button type="submit" disabled={busy || !key.trim()}>
        Link Jira issue
      </Button>
    </form>
  );
}
