import { useCallback, useEffect, useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Banner } from "@cloudflare/kumo/components/banner";
import { DialogFrame } from "./ui.tsx";
import type { RequestFn } from "./model.ts";
import type { ConnectorView } from "../src/connector-inputs.ts";
export function ConnectorsDialog({
  request,
  close,
  refresh,
}: {
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const [items, setItems] = useState<ConnectorView[]>([]),
    [editing, setEditing] = useState<string>(),
    [name, setName] = useState(""),
    [origins, setOrigins] = useState(""),
    [image, setImage] = useState(""),
    [capacity, setCapacity] = useState("1"),
    [token, setToken] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [copied, setCopied] = useState(false);
  const load = useCallback(
    async () =>
      setItems(await request<ConnectorView[]>("/api/workspace/connectors")),
    [request],
  );
  useEffect(() => {
    void load().catch((cause) => setError(cause.message));
  }, [load]);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
      await load();
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Connector update failed.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="connectors-dialog"
        title="Private connectors"
        onClose={close}
        wide
      >
        {error ? <Banner variant="error">{error}</Banner> : null}
        {token ? (
          <section className="connector-form">
            <h3>Connector token</h3>
            <p>Save this token now. It won’t be shown again.</p>
            <Input
              label="Connector token (shown once)"
              value={token}
              readOnly
            />
            <div className="actions">
              <Button
                disabled={busy}
                onClick={() => {
                  void navigator.clipboard
                    .writeText(token)
                    .then(() => setCopied(true))
                    .catch(() => setError("Select and copy the token above."));
                }}
              >
                {copied ? "Copied" : "Copy token"}
              </Button>
              <Button onClick={() => setToken("")}>Done</Button>
            </div>
            <p>
              On the customer host, set <code>LUX_CONNECTOR_TOKEN</code> and run{" "}
              <code>node scripts/connector.ts --help</code> for setup. The host
              needs Podman and the approved worker image.
            </p>
          </section>
        ) : editing ? (
          <form
            className="connector-form"
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                const result = await request<{ token?: string }>(
                  editing === "new"
                    ? "/api/workspace/connectors"
                    : `/api/workspace/connectors/${editing}`,
                  editing === "new" ? "POST" : "PUT",
                  {
                    name,
                    origins: origins
                      .split("\n")
                      .map((value) => value.trim())
                      .filter(Boolean),
                    image,
                    capacity: Number(capacity),
                  },
                );
                setEditing(undefined);
                if (result.token) {
                  setToken(result.token);
                  setCopied(false);
                }
              });
            }}
          >
            <Input
              label="Connector name"
              value={name}
              onValueChange={setName}
              maxLength={100}
              required
              disabled={busy}
            />
            <InputArea
              label="Approved target origins"
              description="One exact HTTP or HTTPS origin per line."
              value={origins}
              onValueChange={setOrigins}
              rows={3}
              required
              disabled={busy}
            />
            <Input
              label="Worker image ID"
              description="Immutable Podman image ID, starting with sha256:."
              value={image}
              onValueChange={setImage}
              required
              disabled={busy}
            />
            <Input
              label="Concurrent workers"
              type="number"
              min={1}
              max={5}
              value={capacity}
              onValueChange={setCapacity}
              required
              disabled={busy}
            />
            <div className="actions">
              <Button type="submit" disabled={busy}>
                {editing === "new" ? "Create connector" : "Save connector"}
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => setEditing(undefined)}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="actions">
              <Button
                disabled={busy}
                onClick={() => {
                  setEditing("new");
                  setName("");
                  setOrigins("");
                  setImage("");
                  setCapacity("1");
                }}
              >
                Add connector
              </Button>
              <Button disabled={busy} onClick={() => void act(load)}>
                Refresh health
              </Button>
            </div>
            <div className="record-list">
              {items.map((item) => (
                <div key={item.id} className="record-row">
                  <div>
                    <p>{item.name}</p>
                    <p>
                      {item.revokedAt
                        ? "Revoked"
                        : item.healthy
                          ? "Connected"
                          : "Offline or needs upgrade"}
                    </p>
                    <p className="connector-origins">
                      {item.origins.join(", ")}
                    </p>
                    {item.heartbeatAt ? (
                      <p>
                        Last seen {new Date(item.heartbeatAt).toLocaleString()}
                      </p>
                    ) : null}
                  </div>
                  {!item.revokedAt ? (
                    <div className="actions">
                      <Button
                        disabled={busy}
                        onClick={() => {
                          setEditing(item.id);
                          setName(item.name);
                          setOrigins(item.origins.join("\n"));
                          setImage(item.image);
                          setCapacity(String(item.capacity));
                        }}
                      >
                        Edit
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const result = await request<{ token: string }>(
                              `/api/workspace/connectors/${item.id}/rotate`,
                              "POST",
                              {},
                            );
                            setToken(result.token);
                            setCopied(false);
                          })
                        }
                      >
                        Rotate token
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(
                              `Revoke ${item.name} and stop its workers? Keep the connector online to confirm removal. Target resources may need manual cleanup.`,
                            )
                          )
                            void act(async () => {
                              await request(
                                `/api/workspace/connectors/${item.id}`,
                                "DELETE",
                              );
                            });
                        }}
                      >
                        Revoke
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
              {!items.length ? <p>No private connectors.</p> : null}
            </div>
          </>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
