"use client";

import {
  useId,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  agentAccess,
  integrations,
  limits,
  logins,
  members,
  providers,
  purchase,
  purchases,
  scopes,
  settingsPages,
  tokens,
  type SettingsPage,
} from "./content/settings.ts";
import type { Run } from "./content/types.ts";
import { Dialog, field, Field, Options } from "./console-dialog.tsx";
import { Menu, MenuChoices, MenuItem } from "./console-menu.tsx";
import { Author, Button, type ConsoleState } from "./console-parts.tsx";
import { Icon } from "./icons.tsx";
import { Mark } from "./marks.tsx";

/* Settings, one short page for each subject. Fetched when it is opened. */

/** What can be changed here. The console keeps it, so it is still there after a look elsewhere. */
const START = {
  prefix: "SUN",
  members: members.map((m) => ({ ...m, invited: false })),
  links: Object.fromEntries(
    integrations.map((x) => [x.id, { on: x.on, where: x.where }]),
  ),
  logins,
  keys: Object.fromEntries(providers.map((p) => [p.id, p.ends])) as Record<
    string,
    string
  >,
  tokens,
  purchases,
  /** Spent in all, in cents, when the first of the connected keys was added, and what earlier keys paid for. */
  keySince: null as number | null,
  onKeys: 0,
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

const small = "text-[#858585]";
const line = "border-t border-white/[0.05] first:border-t-0";

function Block({
  title,
  note,
  action,
  children,
}: {
  title?: string;
  note?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-7 first:mt-0">
      {title && (
        <div className="mb-2 flex min-h-[2.125rem] items-center justify-between gap-3">
          <h4 className="font-ui font-medium text-[#ededeb]">
            {title}
            {note && (
              <span className="ml-2 font-normal text-[#858585]">{note}</span>
            )}
          </h4>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

const List = ({ children }: { children: ReactNode }) => (
  <ul className="border-y border-white/[0.06]">{children}</ul>
);

/** A line of a settings page: what it is, something about it, and its control. */
function Row({
  icon,
  name,
  does,
  children,
}: {
  icon?: ReactNode;
  name: ReactNode;
  does?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li
      className={`flex min-h-[3.25rem] flex-wrap items-center justify-between gap-x-4 gap-y-2 py-[0.625rem] ${line}`}
    >
      <span className="flex min-w-0 items-center gap-3">
        {icon}
        <span className="min-w-0 leading-[1.45]">
          <span className="block font-medium text-[#ededeb]">{name}</span>
          {does && <span className="block text-[#8f8f8d]">{does}</span>}
        </span>
      </span>
      {children && (
        <span className="ml-auto flex items-center gap-3">{children}</span>
      )}
    </li>
  );
}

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

function NumberField({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  const id = useId();
  const set = (v: number) =>
    Number.isFinite(v) && onChange(Math.min(max, Math.max(min, v)));
  const nudge =
    "flex h-full w-8 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#a4a4a2] transition-colors hover:text-white disabled:cursor-default disabled:text-[#4a4a4a] focus-visible:-outline-offset-2 max-lg:w-10";
  return (
    <span className="flex items-center gap-2">
      <span className="flex h-[2.125rem] items-center rounded-[0.5rem] border border-white/[0.1] bg-white/[0.03] transition-colors focus-within:border-white/[0.4] max-lg:h-10">
        <button
          type="button"
          aria-label={`Lower ${label}`}
          disabled={value <= min}
          onClick={() => set(value - step)}
          className={nudge}
        >
          −
        </button>
        <input
          id={id}
          type="number"
          inputMode="decimal"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => set(e.target.valueAsNumber)}
          className="h-full w-[2.75em] bg-transparent text-center tabular-nums text-ink outline-none [appearance:textfield] max-lg:text-[16px] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <button
          type="button"
          aria-label={`Raise ${label}`}
          disabled={value >= max}
          onClick={() => set(value + step)}
          className={nudge}
        >
          +
        </button>
      </span>
      <span className={`w-[4.5em] ${small}`}>{unit}</span>
    </span>
  );
}

const quiet =
  "flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[0.4375rem] px-2 text-[#b4b4b2] transition-colors hover:bg-white/[0.05] hover:text-white data-[state=open]:bg-white/[0.05] data-[state=open]:text-white max-lg:h-10";

/** A quiet button that opens a menu to pick one of a few. */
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
          className={quiet}
        >
          {value}
          <Icon name="open" className="size-[0.875rem] text-[#8a8a8a]" />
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
          className={`${quiet} w-8 justify-center !px-0 max-lg:w-10`}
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
  const [role, setRole] = useState("Member");
  return (
    <Dialog
      title="Invite a member"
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
      <Options
        label="Role"
        value={role}
        options={["Admin", "Member"]}
        onChange={setRole}
      />
    </Dialog>
  );
}

function Workspace({ app, prefs, set, ask, done }: Page) {
  return (
    <>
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
          <Row name="ID prefix" does="Used for new findings">
            <TextSetting
              label="ID prefix"
              value={prefs.prefix}
              className="!w-[6rem]"
              clean={(v) =>
                v
                  .toUpperCase()
                  .replace(/[^A-Z]/g, "")
                  .slice(0, 5)
              }
              onSave={(prefix) => set({ prefix }, "ID prefix saved")}
            />
          </Row>
        </List>
      </Block>
      <Block
        title="Members"
        note={String(prefs.members.length)}
        action={
          <Button
            onClick={() =>
              ask(
                <Invite
                  onClose={done}
                  onInvite={(name, role) =>
                    set(
                      {
                        members: [
                          ...prefs.members,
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
            Invite
          </Button>
        }
      >
        <List>
          {prefs.members.map((m) => (
            <Row
              key={m.name}
              icon={<Author name={m.name} />}
              name={m.name}
              does={m.invited ? "Invited" : undefined}
            >
              {m.role === "Owner" ? (
                <span className="px-2 text-[#8f8f8d]">Owner</span>
              ) : (
                <Pick
                  label={`Role of ${m.name}`}
                  value={m.role}
                  options={["Admin", "Member"]}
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
      </Block>
    </>
  );
}

/* Usage and billing */

const cents = (r: Run) => Math.round(Number(r.cost.slice(1)) * 100);
const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
const total = (runs: Run[]) => runs.reduce((sum, r) => sum + cents(r), 0);
/** Runs that have finished, so what they cost is known. */
const finished = (app: ConsoleState) => app.runs.filter((r) => !app.running(r));

/** Runs use a connected key first. This keeps what they cost while it was connected apart from the credits. */
function withKeys(
  app: ConsoleState,
  prefs: Prefs,
  id: string,
  ends: string,
): Partial<Prefs> {
  const keys = { ...prefs.keys, [id]: ends };
  const spent = total(finished(app));
  const connected = Object.values(keys).some(Boolean);
  if (connected) return { keys, keySince: prefs.keySince ?? spent };
  return {
    keys,
    keySince: null,
    onKeys: prefs.onKeys + spent - (prefs.keySince ?? spent),
  };
}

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

function BuyCredits({
  onBuy,
  onClose,
}: {
  onBuy: (n: number) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("10");
  const amount = Number(text);
  const fine =
    /^\d+(\.\d{1,2})?$/.test(text) &&
    amount >= purchase.min &&
    amount <= purchase.max;
  return (
    <Dialog
      title="Buy Lux credits"
      confirm={fine ? `Buy ${dollars(amount * 100)}` : "Buy"}
      ready={fine}
      onConfirm={() => onBuy(amount)}
      onClose={onClose}
    >
      <Field
        label="Amount in dollars"
        inputMode="decimal"
        value={text}
        onChange={(e) => setText(e.target.value.trim())}
        error={
          text && !fine
            ? `Enter an amount from $${purchase.min} to $${purchase.max}.`
            : undefined
        }
      />
      <div className="flex gap-2">
        {purchase.presets.map((n) => (
          <Button key={n} onClick={() => setText(String(n))}>
            ${n}
          </Button>
        ))}
      </div>
    </Dialog>
  );
}

function Usage({ app, prefs, set, ask, done }: Page) {
  const [today] = useState(() => new Date());
  const day = (ago: number) =>
    new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - ago,
    ).toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  const runs = finished(app);
  const spent = total(runs);
  const bought = prefs.purchases.reduce((sum, p) => sum + p.amount * 100, 0);
  const left = bought - ((prefs.keySince ?? spent) - prefs.onKeys);
  const own = providers.filter((p) => prefs.keys[p.id]).map((p) => p.name);
  const items = "grid items-center gap-4 py-[0.6875rem]";
  return (
    <>
      <Block>
        <List>
          <Row
            name="Lux credits"
            does={own.length ? "Used when no AI key is connected" : undefined}
          >
            <span className="text-[1.125em] font-medium tabular-nums text-ink">
              {dollars(left)}
            </span>
            <Button
              onClick={() =>
                ask(
                  <BuyCredits
                    onClose={done}
                    onBuy={(amount) =>
                      set(
                        {
                          purchases: [
                            { daysAgo: 0, amount },
                            ...prefs.purchases,
                          ],
                        },
                        `${dollars(amount * 100)} added`,
                      )
                    }
                  />,
                )
              }
            >
              Buy credits
            </Button>
          </Row>
          <Row
            name="Your own AI key"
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
      <Block title="Default limits for each run">
        <List>
          {limits.map((l) => (
            <Row key={l.id} name={l.name} does={l.does}>
              <NumberField
                label={`${l.name.toLowerCase()} limit`}
                value={app.values[l.id]!}
                min={l.min}
                max={l.max}
                step={l.step}
                unit={l.unit}
                onChange={(v) => app.setValue(l.id, v)}
              />
            </Row>
          ))}
        </List>
      </Block>
      <Block title="Spent by project" note={`${dollars(spent)} in total`}>
        <List>
          {app.projects.map((p) => {
            const cost = total(runs.filter((r) => r.project === p.name));
            const share = spent ? Math.round((cost / spent) * 100) : 0;
            return (
              <li
                key={p.name}
                className={`${items} grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.5em] ${line}`}
              >
                <span className="text-[#dcdcda]">{p.name}</span>
                <Bar share={share} label={`${share} percent`} />
                <span className="text-right tabular-nums text-[#c4c4c2]">
                  {dollars(cost)}
                </span>
              </li>
            );
          })}
        </List>
      </Block>
      <Block title="Spent by run">
        <List>
          {app.runs.map((r) => (
            <li key={r.id} className={line}>
              <button
                type="button"
                onClick={() => app.go(`runs/${r.id}`)}
                className={`${items} w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_4.25em] text-left transition-colors hover:bg-white/[0.025]`}
              >
                <span className="text-[#dcdcda]">{r.title}</span>
                <span className="tabular-nums text-[#8f8f8d]">{r.pr}</span>
                <span className="text-right tabular-nums text-[#c4c4c2]">
                  {app.running(r) ? "Running" : r.cost}
                </span>
              </button>
            </li>
          ))}
        </List>
      </Block>
      <Block title="Credits bought">
        <List>
          {prefs.purchases.map((p, i) => (
            <li
              key={prefs.purchases.length - i}
              className={`${items} grid-cols-[minmax(0,1fr)_auto] ${line}`}
            >
              <span className="text-[#dcdcda]">{day(p.daysAgo)}</span>
              <span className="tabular-nums text-[#c4c4c2]">
                {dollars(p.amount * 100)}
              </span>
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
  return (
    <Block>
      <List>
        {integrations.map((x) => {
          const link = prefs.links[x.id];
          return (
            <Row
              key={x.id}
              icon={
                <Mark
                  id={x.id}
                  className={`size-[1.125rem] shrink-0 ${link!.on ? "text-[#ededeb]" : "text-[#767676]"}`}
                />
              }
              name={x.name}
              does={x.does}
            >
              {link!.on &&
                (x.places ? (
                  <Pick
                    label={`${x.name} destination`}
                    value={link!.where}
                    options={x.places}
                    onChange={(where) =>
                      change(x.id, { where }, `${x.name} now uses ${where}`)
                    }
                  />
                ) : (
                  <span className="px-2 text-[#8f8f8d]">{link!.where}</span>
                ))}
              <Button
                onClick={() =>
                  link!.on
                    ? ask(
                        <Dialog
                          title={`Disconnect ${x.name}?`}
                          text={
                            x.id === "github"
                              ? "Lux can no longer review pull requests or open fixes."
                              : `Nothing more is sent to ${x.name}.`
                          }
                          confirm="Disconnect"
                          onConfirm={() =>
                            change(
                              x.id,
                              { on: false },
                              `${x.name} disconnected`,
                            )
                          }
                          onClose={done}
                        />,
                      )
                    : change(x.id, { on: true }, `${x.name} connected`)
                }
              >
                <span className="min-w-[5.25em]">
                  {link!.on ? "Disconnect" : "Connect"}
                </span>
                <span className="sr-only"> {x.name}</span>
              </Button>
            </Row>
          );
        })}
      </List>
    </Block>
  );
}

/* Credentials */

function AddLogin({
  projects,
  onAdd,
  onClose,
}: {
  projects: string[];
  onAdd: (name: string, project: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [user, setUser] = useState("");
  const [secret, setSecret] = useState("");
  const [project, setProject] = useState(projects[0]);
  return (
    <Dialog
      title="Add a login"
      text="Use a test account, not a real customer."
      confirm="Add login"
      ready={Boolean(name.trim() && user.trim() && secret)}
      onConfirm={() => onAdd(name.trim(), project!)}
      onClose={onClose}
    >
      <Field
        label="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Wholesale customer"
      />
      <Options
        label="Project"
        value={project!}
        options={projects}
        onChange={setProject}
      />
      <Field
        label="Email or username"
        value={user}
        onChange={(e) => setUser(e.target.value)}
      />
      <Field
        label="Password"
        type="password"
        autoComplete="new-password"
        value={secret}
        onChange={(e) => setSecret(e.target.value)}
      />
    </Dialog>
  );
}

function Credentials({ app, prefs, set, ask, done }: Page) {
  return (
    <Block
      title="Login profiles"
      action={
        <Button
          onClick={() =>
            ask(
              <AddLogin
                projects={app.projects.map((p) => p.name)}
                onClose={done}
                onAdd={(name, project) =>
                  set(
                    { logins: [...prefs.logins, { name, project, used: "" }] },
                    "Login added",
                  )
                }
              />,
            )
          }
        >
          Add login
        </Button>
      }
    >
      <List>
        {prefs.logins.map((l) => (
          <Row
            key={l.name}
            name={l.name}
            does={`${l.project}. ${l.used ? `Last used in ${l.used}` : "Not used yet"}`}
          >
            <span
              className={`tracking-[0.1em] max-sm:hidden ${small}`}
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
      {!prefs.logins.length && (
        <p className={`py-4 ${small}`}>No logins yet.</p>
      )}
    </Block>
  );
}

/* AI provider keys */

function AddKey({
  name,
  onAdd,
  onClose,
}: {
  name: string;
  onAdd: (ends: string) => void;
  onClose: () => void;
}) {
  const [key, setKey] = useState("");
  return (
    <Dialog
      title={`Connect ${name}`}
      confirm="Save key"
      ready={key.trim().length > 7}
      onConfirm={() => onAdd(key.trim().slice(-4))}
      onClose={onClose}
    >
      <Field
        label="Key"
        type="password"
        autoComplete="new-password"
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
    </Dialog>
  );
}

function Keys({ app, prefs, set, ask, done }: Page) {
  const save = (id: string, ends: string, said: string) =>
    set(withKeys(app, prefs, id, ends), said);
  return (
    <Block>
      <List>
        {providers.map((p) => {
          const ends = prefs.keys[p.id];
          return (
            <Row
              key={p.id}
              name={p.name}
              does={
                ends ? (
                  <span className="font-mono text-[0.95em]">sk-...{ends}</span>
                ) : (
                  "Not connected"
                )
              }
            >
              <Button
                onClick={() =>
                  ask(
                    ends ? (
                      <Dialog
                        title={`Remove the ${p.name} key?`}
                        text={
                          providers.some(
                            (x) => x.id !== p.id && prefs.keys[x.id],
                          )
                            ? "Runs use your other key."
                            : "Runs use your Lux credits."
                        }
                        confirm="Remove"
                        onConfirm={() =>
                          save(p.id, "", `${p.name} key removed`)
                        }
                        onClose={done}
                      />
                    ) : (
                      <AddKey
                        name={p.name}
                        onClose={done}
                        onAdd={(v) => save(p.id, v, `${p.name} connected`)}
                      />
                    ),
                  )
                }
              >
                <span className="min-w-[4.25em]">
                  {ends ? "Remove" : "Connect"}
                </span>
                <span className="sr-only"> {p.name}</span>
              </Button>
            </Row>
          );
        })}
      </List>
      <p className={`mt-3 leading-[1.5] ${small}`}>
        With your own key, your AI provider bills you directly.
      </p>
    </Block>
  );
}

/* API tokens */

function NewToken({
  taken,
  onCreate,
  onClose,
}: {
  taken: string[];
  onCreate: (name: string, scope: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState(scopes[0]);
  const used = taken.includes(name.trim());
  return (
    <Dialog
      title="Create a token"
      confirm="Create token"
      ready={Boolean(name.trim()) && !used}
      onConfirm={() => onCreate(name.trim(), scope!)}
      onClose={onClose}
    >
      <Field
        label="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Nightly export"
        error={used ? "There is already a token with this name." : undefined}
      />
      <Options
        label="Scope"
        value={scope!}
        options={scopes}
        onChange={setScope}
      />
    </Dialog>
  );
}

function Tokens({ prefs, set, ask, done }: Page) {
  return (
    <Block
      title="Tokens"
      action={
        <Button
          onClick={() =>
            ask(
              <NewToken
                taken={prefs.tokens.map((t) => t.name)}
                onClose={done}
                onCreate={(name, scope) =>
                  set(
                    {
                      tokens: [
                        ...prefs.tokens,
                        {
                          name,
                          scope,
                          used: "",
                          ends: (4096 + prefs.tokens.length * 733).toString(16),
                        },
                      ],
                    },
                    "Token created",
                  )
                }
              />,
            )
          }
        >
          Create token
        </Button>
      }
    >
      <List>
        {prefs.tokens.map((t) => (
          <Row
            key={t.name}
            name={t.name}
            does={`${t.scope}. ${t.used ? `Last used ${t.used}` : "Not used yet"}`}
          >
            <span className={`font-mono text-[0.95em] max-sm:hidden ${small}`}>
              lux_...{t.ends}
            </span>
            <Button
              onClick={() =>
                ask(
                  <Dialog
                    title={`Revoke ${t.name}?`}
                    text="Anything that uses this token stops working right away."
                    confirm="Revoke"
                    onConfirm={() =>
                      set(
                        { tokens: prefs.tokens.filter((x) => x !== t) },
                        "Token revoked",
                      )
                    }
                    onClose={done}
                  />,
                )
              }
            >
              Revoke<span className="sr-only"> {t.name}</span>
            </Button>
          </Row>
        ))}
      </List>
      {!prefs.tokens.length && (
        <p className={`py-4 ${small}`}>No tokens yet.</p>
      )}
    </Block>
  );
}

/* Agent access */

function Command({ text, name }: { text: string; name: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-2 flex items-start gap-2 rounded-[0.5rem] border border-white/[0.08] bg-[#080808] py-[0.3125rem] pl-3 pr-[0.3125rem]">
      <code className="min-w-0 flex-1 self-center break-words font-mono text-[0.95em] leading-[1.5] text-[#dcdcda]">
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
        <p className="leading-[1.5] text-[#b4b4b2]">{agentAccess.cli}</p>
      </Block>
    </>
  );
}

const PAGES: Record<SettingsPage, (p: Page) => ReactNode> = {
  workspace: Workspace,
  usage: Usage,
  connections: Connections,
  credentials: Credentials,
  keys: Keys,
  tokens: Tokens,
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
  return (
    <div className="mx-auto max-w-[46rem] px-4 pb-12 pt-6 lg:px-8 lg:pt-10">
      <h3
        data-title
        tabIndex={-1}
        className="mb-6 font-sans text-[1.5rem] font-[650] leading-[1.9rem] text-ink outline-none"
      >
        {known!.name}
      </h3>
      <View
        app={app}
        prefs={now}
        set={(change, said) => {
          onPrefs({ ...now, ...change });
          app.say(said);
        }}
        ask={ask}
        done={() => ask(null)}
      />
      {dialog}
    </div>
  );
}
