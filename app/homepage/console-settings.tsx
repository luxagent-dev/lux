"use client";

import {
  useState,
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Readout } from "../../web/uiarc/animated-counter/animated-counter";
import {
  agentAccess,
  allowance,
  integrations,
  logins,
  members,
  providers,
  roles,
  settingsPages,
  type SettingsPage,
} from "./content/settings.ts";
import type { Run } from "./content/types.ts";
import { Dialog, field, Field, Options } from "./console-dialog.tsx";
import { Menu, MenuChoices, MenuItem, MenuLine } from "./console-menu.tsx";
import { Author, Button, type ConsoleState } from "./console-parts.tsx";
import { Block, line, List, Row, small } from "./console-rows.tsx";
import { Icon } from "./icons.tsx";
import { Mark } from "./marks.tsx";

/* Settings, one short page for each subject. Fetched when it is opened. */

/** What can be changed here. The console keeps it, so it is still there after a look elsewhere. */
const START = {
  members: members.map((m) => ({ ...m, invited: false })),
  links: Object.fromEntries(
    integrations.map((x) => [x.id, { on: x.on, where: x.where }]),
  ),
  logins,
  keys: Object.fromEntries(providers.map((p) => [p.id, p.ends])) as Record<
    string,
    string
  >,
};
export type Prefs = typeof START;

type Page = {
  app: ConsoleState;
  prefs: Prefs;
  set: (change: Partial<Prefs>, said: string) => void;
  /** Opens a dialog. */
  ask: Dispatch<SetStateAction<ReactNode>>;
  done: () => void;
};

/** Saved when you leave the field or press Enter. */
function TextSetting({
  label,
  value,
  className,
  clean,
  onSave,
}: {
  label: string;
  value: string;
  className: string;
  clean: (v: string) => string;
  onSave: (v: string) => void;
}) {
  const [text, setText] = useState(value);
  const save = () => {
    const next = clean(text);
    setText(next || value);
    if (next && next !== value) onSave(next);
  };
  return (
    <input
      aria-label={label}
      value={text}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
        if (e.key === "Escape") {
          e.stopPropagation();
          setText(value);
        }
      }}
      className={`${field} ${className}`}
    />
  );
}

const quiet =
  "flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[0.4375rem] px-2 text-[#a4a4a2] transition-colors hover:bg-white/[0.05] hover:text-white data-[state=open]:bg-white/[0.05] data-[state=open]:text-white max-lg:h-11";

/** Looks like `Button`, and can open a menu. */
const plain =
  "flex h-[2.125rem] min-w-[6.5em] cursor-pointer items-center justify-center whitespace-nowrap rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] px-3 font-medium text-[#ededeb] transition-colors hover:border-white/[0.22] hover:text-white data-[state=open]:text-white max-lg:h-11";

/** A button that opens a menu to pick one of a few. */
function Pick({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  return (
    <Menu
      label={label}
      className="min-w-[10rem]"
      trigger={
        <button
          type="button"
          aria-label={`${label}: ${value}`}
          className={`${plain} justify-between gap-2 !font-normal`}
        >
          {value}
          <Icon name="open" className="size-[0.875rem] text-[#858585]" />
        </button>
      }
    >
      <MenuChoices
        value={value}
        onChange={onChange}
        choices={options.map((o) => ({ value: o, name: o }))}
      />
    </Menu>
  );
}

function More({ name, children }: { name: string; children: ReactNode }) {
  return (
    <Menu
      label={`Actions for ${name}`}
      trigger={
        <button
          type="button"
          aria-label={`Actions for ${name}`}
          className={`${quiet} w-8 justify-center !px-0 max-lg:w-11`}
        >
          <Icon name="more" className="size-[1.125rem]" />
        </button>
      }
    >
      {children}
    </Menu>
  );
}

/* Workspace */

function Invite({
  onInvite,
  onClose,
}: {
  onInvite: (name: string, role: string) => void;
  onClose: () => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("Operator");
  return (
    <Dialog
      title="Invite people"
      confirm="Send invite"
      ready={/^\S+@\S+\.\S+$/.test(email)}
      onConfirm={() => onInvite(email, role)}
      onClose={onClose}
    >
      <Field
        label="Email"
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="name@company.com"
      />
      <Options label="Role" value={role} options={roles} onChange={setRole} />
    </Dialog>
  );
}

function General({ app }: Page) {
  const spent = total(finished(app));
  return (
    <Block>
      <List>
        <Row name="Name">
          <TextSetting
            label="Workspace name"
            value={app.workspace}
            className="lg:!w-[14rem]"
            clean={(v) => v.trim().slice(0, 24)}
            onSave={(v) => {
              app.rename(v);
              app.say("Name saved");
            }}
          />
        </Row>
        <Row name="Monthly usage" does={`${dollars(spent)} spent`}>
          <Button onClick={() => app.go("settings/usage")}>View usage</Button>
        </Row>
      </List>
    </Block>
  );
}

/* Members */

function Members({ prefs, set }: Page) {
  return (
    <List>
      {prefs.members.map((m) => (
        <Row
          key={m.name}
          icon={<Author name={m.name} />}
          name={m.name}
          does={m.invited ? "Invited" : undefined}
        >
          {m === prefs.members[0] ? (
            <span className={`px-3 ${small}`}>{m.role}</span>
          ) : (
            <Pick
              label={`Role of ${m.name}`}
              value={m.role}
              options={roles}
              onChange={(role) =>
                set(
                  {
                    members: prefs.members.map((x) =>
                      x === m ? { ...x, role } : x,
                    ),
                  },
                  "Role saved",
                )
              }
            />
          )}
        </Row>
      ))}
    </List>
  );
}

/* Usage and billing */

const cents = (r: Run) => Math.round(Number(r.cost.slice(1)) * 100);
const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
const total = (runs: Run[]) => runs.reduce((sum, r) => sum + cents(r), 0);
/** Runs that have finished, so what they cost is known. */
const finished = (app: ConsoleState) => app.runs.filter((r) => !app.running(r));

function Bar({ share, label }: { share: number; label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className="block h-[0.375rem] w-full overflow-hidden rounded-full bg-white/[0.08]"
    >
      <span
        className="block h-full rounded-full bg-[#c4c4c2]"
        style={{ width: `${share}%` }}
      />
    </span>
  );
}

function Usage({ app, prefs }: Page) {
  const runs = finished(app);
  const spent = total(runs);
  const own = providers.filter((p) => prefs.keys[p.id]).map((p) => p.name);
  const active = app.runs.filter((r) => app.running(r)).length;
  const items = "grid items-center gap-4 py-[0.6875rem]";
  const most = allowance.monthly * 100;
  return (
    <>
      <dl className="mb-6 grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-x-8">
        <div>
          <dt className={small}>Monthly spending</dt>
          <dd className="mb-3 mt-1 text-[1.125rem] tabular-nums text-[#ededeb]">
            <Readout value={spent} text={dollars(spent)} /> /{" "}
            <Readout value={most} text={dollars(most)} />
          </dd>
          <Bar
            share={(spent / most) * 100}
            label={`${Math.round((spent / most) * 100)} percent of the limit`}
          />
        </div>
        <div>
          <dt className={small}>Active runs</dt>
          <dd className="mt-1 text-[1.125rem] tabular-nums text-[#ededeb]">
            <Readout value={active} /> / <Readout value={allowance.atOnce} />
          </dd>
        </div>
      </dl>
      <Block>
        <List>
          <Row
            name="AI provider keys"
            does={
              own.length
                ? `${own.join(" and ")} ${own.length > 1 ? "bill" : "bills"} you directly`
                : "None connected"
            }
          >
            <Button onClick={() => app.go("settings/keys")}>
              {own.length ? "Manage keys" : "Connect a key"}
            </Button>
          </Row>
        </List>
      </Block>
      <Block title="Use by project">
        <List>
          {app.projects.map((p) => {
            const cost = total(runs.filter((r) => r.project === p.name));
            const share = spent ? Math.round((cost / spent) * 100) : 0;
            return (
              <li
                key={p.name}
                className={`${items} grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.5em] ${line}`}
              >
                <span className="text-[#c4c4c2]">{p.name}</span>
                <Bar share={share} label={`${share} percent`} />
                <span className="text-right tabular-nums text-[#c4c4c2]">
                  <Readout value={cost} text={dollars(cost)} />
                </span>
              </li>
            );
          })}
        </List>
      </Block>
      <Block title="Use by run">
        <List>
          {app.runs.map((r) => (
            <li key={r.id} className={line}>
              <button
                type="button"
                onClick={() => app.go(`runs/${r.id}`)}
                className={`${items} w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_4.25em] text-left transition-colors hover:bg-white/[0.025]`}
              >
                <span className="text-[#c4c4c2]">{r.title}</span>
                <span className="tabular-nums text-[#858585]">{r.pr}</span>
                <span className="text-right tabular-nums text-[#c4c4c2]">
                  {app.running(r) ? "Running" : r.cost}
                </span>
              </button>
            </li>
          ))}
        </List>
      </Block>
    </>
  );
}

/* Connections */

function Connections({ prefs, set, ask, done }: Page) {
  const change = (
    id: string,
    next: Partial<{ on: boolean; where: string }>,
    said: string,
  ) =>
    set(
      { links: { ...prefs.links, [id]: { ...prefs.links[id]!, ...next } } },
      said,
    );
  const disconnect = (x: (typeof integrations)[number]) =>
    ask(
      <Dialog
        title={`Disconnect ${x.name}?`}
        text={
          x.id === "github"
            ? "Lux can no longer test pull requests or open draft fixes."
            : `Nothing more is sent to ${x.name}.`
        }
        confirm="Disconnect"
        onConfirm={() => change(x.id, { on: false }, `${x.name} disconnected`)}
        onClose={done}
      />,
    );
  return (["Bug alerts", "Issue trackers", "Deployment runs"] as const).map(
    (group) => (
      <Block key={group} title={group}>
        <List>
          {integrations
            .filter((x) => x.group === group)
            .map((x) => {
              const { on, where } = prefs.links[x.id]!;
              return (
                <Row
                  key={x.id}
                  icon={
                    <Mark
                      id={x.id}
                      className={`size-[1.125rem] shrink-0 ${on ? "text-[#ededeb]" : "text-[#858585]"}`}
                    />
                  }
                  name={x.name}
                  does={x.does}
                >
                  <span className={small}>{on ? where : "Not connected"}</span>
                  {on ? (
                    <Menu
                      label={`Manage ${x.name}`}
                      className="min-w-[10rem]"
                      trigger={
                        <button type="button" className={plain}>
                          Manage<span className="sr-only"> {x.name}</span>
                        </button>
                      }
                    >
                      {x.places && (
                        <>
                          <MenuChoices
                            value={where}
                            onChange={(to) =>
                              change(
                                x.id,
                                { where: to },
                                `${x.name} now uses ${to}`,
                              )
                            }
                            choices={x.places.map((o) => ({
                              value: o,
                              name: o,
                            }))}
                          />
                          <MenuLine />
                        </>
                      )}
                      <MenuItem onSelect={() => disconnect(x)}>
                        Disconnect
                      </MenuItem>
                    </Menu>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        change(x.id, { on: true }, `${x.name} connected`)
                      }
                      className={plain}
                    >
                      {x.id === "webhooks" ? "Set up" : "Connect"}
                      <span className="sr-only"> {x.name}</span>
                    </button>
                  )}
                </Row>
              );
            })}
        </List>
      </Block>
    ),
  );
}

/* Credentials */

/** One label above its control. */
function Labeled({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-[0.375rem] text-[#a4a4a2]">{name}</p>
      <div className="flex">{children}</div>
    </div>
  );
}

function Credentials({ app, prefs, set, ask, done }: Page) {
  const projects = app.projects.map((p) => p.name);
  const [project, setProject] = useState(projects[0]!);
  const [user, setUser] = useState("");
  const [secret, setSecret] = useState("");
  const saved = prefs.logins.filter((l) => l.project === project);
  const ready = Boolean(user.trim() && secret);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    set(
      { logins: [...prefs.logins, { name: user.trim(), project }] },
      "Login saved",
    );
    setUser("");
    setSecret("");
  };
  return (
    <>
      <Labeled name="Project">
        <Pick
          label="Project"
          value={project}
          options={projects}
          onChange={setProject}
        />
      </Labeled>
      <Block title="Test logins">
        {saved.length ? (
          <List>
            {saved.map((l) => (
              <Row key={l.name} name={l.name}>
                <span
                  className={`tracking-[0.1em] ${small}`}
                  aria-label="Password hidden"
                  role="img"
                >
                  ••••••••
                </span>
                <More name={l.name}>
                  <MenuItem
                    onSelect={() =>
                      ask(
                        <Dialog
                          title={`Remove ${l.name}?`}
                          text="Runs can no longer sign in with it."
                          confirm="Remove"
                          onConfirm={() =>
                            set(
                              { logins: prefs.logins.filter((x) => x !== l) },
                              "Login removed",
                            )
                          }
                          onClose={done}
                        />,
                      )
                    }
                  >
                    Remove login
                  </MenuItem>
                </More>
              </Row>
            ))}
          </List>
        ) : (
          <p className={small}>No test login is saved.</p>
        )}
      </Block>
      <form onSubmit={save} className="mt-7 flex flex-col gap-4">
        <Field
          label="Test username"
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
        <Field
          label="Test password"
          type="password"
          autoComplete="new-password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <div className="flex justify-end">
          <Button strong submit disabled={!ready}>
            Save credential
          </Button>
        </div>
      </form>
    </>
  );
}

/* AI provider keys */

function Keys({ prefs, set, ask, done }: Page) {
  const [id, setId] = useState<string>(providers[0]!.id);
  const [key, setKey] = useState("");
  const { name } = providers.find((p) => p.id === id)!;
  const ends = prefs.keys[id];
  const ready = key.trim().length > 7;
  const keep = (value: string, said: string) =>
    set({ keys: { ...prefs.keys, [id]: value } }, said);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        keep(key.trim().slice(-4), `${name} key saved`);
        setKey("");
      }}
      className="flex flex-col gap-5"
    >
      <Labeled name="Provider">
        <Pick
          label="Provider"
          value={name}
          options={providers.map((p) => p.name)}
          onChange={(to) => {
            setId(providers.find((p) => p.name === to)!.id);
            setKey("");
          }}
        />
      </Labeled>
      {ends ? (
        <div>
          <p className="mb-[0.375rem] text-[#a4a4a2]">Saved key</p>
          <div className="flex items-center justify-between gap-4 border-y border-white/[0.05] py-2">
            <span className="font-mono text-[#ededeb]">sk-...{ends}</span>
            <Button
              onClick={() =>
                ask(
                  <Dialog
                    title={`Remove the ${name} key?`}
                    text="Agents that use it can no longer run."
                    confirm="Remove"
                    onConfirm={() => keep("", `${name} key removed`)}
                    onClose={done}
                  />,
                )
              }
            >
              Remove
            </Button>
          </div>
        </div>
      ) : (
        <Field
          label={`${name} API key`}
          type="password"
          autoComplete="new-password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      )}
      <p className={small}>Usage is billed to your {name} account.</p>
      {!ends && (
        <div className="flex justify-end">
          <Button strong submit disabled={!ready}>
            Validate and save
          </Button>
        </div>
      )}
    </form>
  );
}

/* Agent access */

function Command({ text, name }: { text: string; name: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-2 flex items-start gap-2 rounded-[0.5rem] border border-white/[0.08] bg-[#080808] py-[0.3125rem] pl-3 pr-[0.3125rem]">
      <code className="min-w-0 flex-1 self-center break-words font-mono text-[0.95em] leading-[1.5] text-[#c4c4c2]">
        {text.split(" ").map((word, i) => (
          <span key={i}>
            {i > 0 && " "}
            <span className="whitespace-nowrap">{word}</span>
          </span>
        ))}
      </code>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(text).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            },
            () => {},
          )
        }
        className={`${quiet} h-7 shrink-0`}
      >
        <Icon
          name={copied ? "check" : "copy"}
          className="size-4"
          stroke={copied ? 2 : 1.5}
        />
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        <span className="sr-only"> {name}</span>
      </button>
    </span>
  );
}

function Agents() {
  return (
    <>
      <Block title="Connect a coding agent">
        <List>
          {agentAccess.agents.map((a) => (
            <li key={a.name} className={`py-4 ${line}`}>
              <p className="flex flex-wrap justify-between gap-x-4">
                <span className="font-medium text-[#ededeb]">{a.name}</span>
                <span className={small}>{a.after}</span>
              </p>
              <Command text={a.command} name={`the command for ${a.name}`} />
            </li>
          ))}
          <li className={`py-4 ${line}`}>
            <p className="font-medium text-[#ededeb]">Any other agent</p>
            <Command text={agentAccess.mcp} name="the MCP address" />
          </li>
        </List>
      </Block>
      <Block title="Command line">
        <p className="leading-[1.5] text-[#a4a4a2]">{agentAccess.cli}</p>
      </Block>
    </>
  );
}

const PAGES: Record<SettingsPage, (p: Page) => ReactNode> = {
  workspace: General,
  members: Members,
  usage: Usage,
  connections: Connections,
  credentials: Credentials,
  keys: Keys,
  agents: Agents,
};

export function SettingsView({
  page,
  app,
  prefs,
  onPrefs,
}: {
  page: string;
  app: ConsoleState;
  prefs: Prefs | null;
  onPrefs: (p: Prefs) => void;
}) {
  const [dialog, ask] = useState<ReactNode>(null);
  const known = settingsPages.find((p) => p.id === page) ?? settingsPages[0];
  const View = PAGES[known!.id];
  const now = prefs ?? START;
  const set = (change: Partial<Prefs>, said: string) => {
    onPrefs({ ...now, ...change });
    app.say(said);
  };
  const done = () => ask(null);
  return (
    <div className="mx-auto max-w-[46rem] px-4 pb-12 pt-6 lg:px-8 lg:pt-8">
      <div className="mb-6 flex min-h-[2.125rem] items-center justify-between gap-4">
        <h3
          data-title
          tabIndex={-1}
          className="font-sans text-[1.625rem] font-[650] leading-[2rem] tracking-[-0.01em] text-ink outline-none"
        >
          {known!.name}
        </h3>
        {known!.id === "members" && (
          <Button
            strong
            onClick={() =>
              ask(
                <Invite
                  onClose={done}
                  onInvite={(name, role) =>
                    set(
                      {
                        members: [
                          ...now.members,
                          { name, role, invited: true },
                        ],
                      },
                      "Invite sent",
                    )
                  }
                />,
              )
            }
          >
            Invite people
          </Button>
        )}
      </div>
      <View app={app} prefs={now} set={set} ask={ask} done={done} />
      {dialog}
    </div>
  );
}
