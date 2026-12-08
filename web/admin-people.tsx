"use client";

import { useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Table } from "@cloudflare/kumo/components/table";
import {
  createResetLink,
  removePersonFromServer,
} from "../app/local-session.ts";
import { ConfirmDialog, type Confirmation } from "./dialogs.tsx";
import { LocalDate } from "./ui.tsx";

export interface ServerPerson {
  id: string;
  email: string;
  owner: boolean;
  joinedAt: string | null;
}

// The server owner's list of accounts on a self-hosted server. People join
// through workspace invitations; here the owner resets passwords and removes
// people.
export default function AdminPeople({ people }: { people: ServerPerson[] }) {
  const [list, setList] = useState(people);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [reset, setReset] = useState<{ email: string; url: string }>();
  const [confirmation, setConfirmation] = useState<Confirmation>();

  const makeResetLink = async (person: ServerPerson) => {
    setBusy(person.id);
    setError(undefined);
    const result = await createResetLink(person.id);
    setBusy(undefined);
    if (result.error || !result.url) return setError(result.error);
    setReset({ email: person.email, url: result.url });
  };

  const remove = (person: ServerPerson) =>
    setConfirmation({
      title: `Remove ${person.email}?`,
      description:
        "They're signed out, leave every workspace, and their API tokens and agent connections stop working. Their work stays in company workspaces. You can invite them again later.",
      action: "Remove",
      destructive: true,
      resolve: async (confirmed) => {
        setConfirmation(undefined);
        if (!confirmed) return;
        setBusy(person.id);
        setError(undefined);
        const result = await removePersonFromServer(person.id);
        setBusy(undefined);
        if (result.error) return setError(result.error);
        setList((current) => current.filter((item) => item.id !== person.id));
        if (reset?.email === person.email) setReset(undefined);
      },
    });

  return (
    <main className="admin-main admin-people">
      <div className="admin-heading">
        <h1>People</h1>
      </div>
      <p className="admin-people-intro">
        To add someone, invite them from a company workspace's members settings.
      </p>
      {error ? <Banner variant="error" title={error} /> : null}
      {reset ? (
        <div className="admin-people-reset">
          <Input
            label={`Reset link for ${reset.email}`}
            value={reset.url}
            readOnly
          />
          <Button
            variant="secondary"
            onClick={() => void navigator.clipboard.writeText(reset.url)}
          >
            Copy link
          </Button>
          <p>
            Send this link to {reset.email}. It works once, within 24 hours.
          </p>
        </div>
      ) : null}
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Email</Table.Head>
            <Table.Head>Joined</Table.Head>
            <Table.Head aria-label="Actions" />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {list.map((person) => (
            <Table.Row key={person.id}>
              <Table.Cell className="admin-people-email">
                {person.email}
              </Table.Cell>
              <Table.Cell>
                {person.joinedAt ? (
                  <LocalDate value={person.joinedAt} />
                ) : (
                  "Server owner"
                )}
              </Table.Cell>
              <Table.Cell>
                {person.owner ? null : (
                  <div className="admin-people-actions">
                    <Button
                      variant="secondary"
                      disabled={busy === person.id}
                      onClick={() => void makeResetLink(person)}
                    >
                      Create reset link
                    </Button>
                    <Button
                      variant="secondary-destructive"
                      disabled={busy === person.id}
                      onClick={() => remove(person)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {confirmation ? (
        <ConfirmDialog
          confirmation={confirmation}
          close={(confirmed) => confirmation.resolve(confirmed)}
        />
      ) : null}
    </main>
  );
}
