"use client";

import { useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Table } from "@cloudflare/kumo/components/table";
import {
  createResetLink,
  removePersonFromServer,
  type ResetLinkResult,
  serverPeople,
} from "../app/local-session.ts";
import { ConfirmDialog, type Confirmation } from "./dialogs.tsx";
import { LocalDate } from "./ui.tsx";

export interface ServerPerson {
  id: string;
  email: string;
  owner: boolean;
  joinedAt: string | null;
  // How many people they shared their own findings queue with. The server owner
  // can't be removed, so this is 0 for them.
  queueMembers: number;
  // How the person can sign in now.
  signIn: { password: boolean; sso: boolean };
}

const TRY_AGAIN = "That didn't work. Try again in a minute.";

// The server's identity provider, when it has single sign-on.
export interface ServerSso {
  name: string;
  // Only the server owner may use a password.
  required: boolean;
}

function signInMethods(person: ServerPerson, sso: ServerSso) {
  const methods = [
    ...(person.signIn.password ? ["Password"] : []),
    ...(person.signIn.sso ? [sso.name] : []),
  ];
  // A person without a link is linked by email the first time they use it.
  return methods.join(" and ") || `${sso.name}, not used yet`;
}

function removalEffects({ queueMembers }: ServerPerson) {
  return [
    "They're signed out, leave every workspace, and their API tokens and agent connections stop working.",
    ...(queueMembers
      ? [
          `Their own findings queue closes for the ${queueMembers === 1 ? "person" : `${queueMembers} people`} they shared it with.`,
        ]
      : []),
    "Their work stays in company workspaces.",
    "You can invite them again later.",
  ].join(" ");
}

// The server owner's list of accounts on a self-hosted server. People join
// through workspace invitations; here the owner resets passwords and removes
// people.
export default function AdminPeople({
  people,
  sso,
}: {
  people: ServerPerson[];
  sso?: ServerSso;
}) {
  const [list, setList] = useState(people);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [reset, setReset] = useState<{ email: string; url: string }>();
  const [confirmation, setConfirmation] = useState<Confirmation>();

  const makeResetLink = async (person: ServerPerson) => {
    setBusy(person.id);
    setError(undefined);
    const result = await createResetLink(person.id).catch(
      (): ResetLinkResult => ({ error: TRY_AGAIN }),
    );
    setBusy(undefined);
    if (result.error || !result.url) return setError(result.error);
    setReset({ email: person.email, url: result.url });
  };

  const remove = (person: ServerPerson) =>
    setConfirmation({
      title: `Remove ${person.email}?`,
      description: removalEffects(person),
      action: "Remove",
      destructive: true,
      resolve: async (confirmed) => {
        setConfirmation(undefined);
        if (!confirmed) return;
        setBusy(person.id);
        setError(undefined);
        const result = await removePersonFromServer(person.id).catch(
          () => undefined,
        );
        if (!result) {
          // The answer was lost, so the list shows whether they are still here.
          const { people: current } = await serverPeople().catch(
            (): { people?: ServerPerson[] } => ({}),
          );
          setBusy(undefined);
          if (current) setList(current);
          if (!current || current.some((item) => item.id === person.id))
            return setError(TRY_AGAIN);
        } else {
          setBusy(undefined);
          if (result.error) setError(result.error);
          if (!result.done) return;
          setList((current) => current.filter((item) => item.id !== person.id));
        }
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
      {/* Always on the page, so a screen reader announces a new message. */}
      <div role="alert">
        {error ? <Banner variant="error" title={error} /> : null}
      </div>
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
            {sso ? <Table.Head>Signs in with</Table.Head> : null}
            <Table.Head aria-label="Actions" />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {list.map((person) => (
            <Table.Row key={person.id}>
              <Table.Cell>{person.email}</Table.Cell>
              <Table.Cell>
                {person.joinedAt ? (
                  <LocalDate value={person.joinedAt} />
                ) : (
                  "Server owner"
                )}
              </Table.Cell>
              {sso ? (
                <Table.Cell className="admin-people-sign-in">
                  {signInMethods(person, sso)}
                </Table.Cell>
              ) : null}
              <Table.Cell>
                {person.owner ? null : (
                  <div className="admin-people-actions">
                    {sso?.required ? null : (
                      <Button
                        variant="secondary"
                        disabled={busy === person.id}
                        onClick={() => void makeResetLink(person)}
                      >
                        Create reset link
                      </Button>
                    )}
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
