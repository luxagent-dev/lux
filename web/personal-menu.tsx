import { useRef, useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { SettingsList, SettingsRow } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import { ArrowLeftIcon, DownIcon, EditIcon } from "./icons.tsx";
import type { PersonalProfile } from "../src/workspace-inputs.ts";
import type { RequestFn } from "./model.ts";

async function resize(file: File) {
  if (
    file.size > 5000000 ||
    !["image/jpeg", "image/png", "image/webp"].includes(file.type)
  )
    throw new Error("Choose a JPG, PNG or WebP photo under 5 MB.");
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const size = Math.min(image.width, image.height);
    canvas
      .getContext("2d")!
      .drawImage(
        image,
        (image.width - size) / 2,
        (image.height - size) / 2,
        size,
        size,
        0,
        0,
        128,
        128,
      );
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    image.close();
  }
}

export function Avatar({
  photo,
  label,
}: {
  photo?: string | null;
  label: string;
}) {
  return (
    <span
      className="profile-avatar"
      aria-hidden="true"
      data-initial={label.charAt(0).toUpperCase()}
    >
      {photo ? <img src={photo} alt="" /> : null}
    </span>
  );
}
export function PersonalMenu({
  page = false,
  email,
  profile,
  save,
  request,
  signOut,
}: {
  page?: boolean;
  email?: string;
  profile?: PersonalProfile;
  save: (p: PersonalProfile) => void;
  request: RequestFn;
  signOut?: () => void;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [name, setName] = useState(""),
    [photo, setPhoto] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null),
    picker = useRef<HTMLInputElement>(null);
  const label = profile?.name || email || "Your profile";
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const edit = () => {
    setName(profile?.name || "");
    setPhoto(profile?.photo || null);
    setError("");
    setOpen(true);
  };
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {page ? (
        <SettingsList label="Your profile">
          <SettingsRow
            label="Photo"
            value={<Avatar photo={profile?.photo} label={label} />}
          />
          <SettingsRow label="Full name" value={profile?.name || "—"} />
          {email && <SettingsRow label="Email" value={email} />}
          <SettingsRow
            label="Edit profile"
            icon={<EditIcon />}
            onClick={edit}
          />
        </SettingsList>
      ) : (
        <Menu>
          <Menu.Trigger
            render={
              <Button
                ref={opener}
                variant="ghost"
                className="personal-trigger"
                aria-label={`Personal menu for ${label}`}
              />
            }
          >
            <Avatar photo={profile?.photo} label={label} />
            <span>{label}</span>
            <DownIcon />
          </Menu.Trigger>
          <Menu.Content side="top" className="personal-menu">
            <div className="personal-summary">
              <Avatar photo={profile?.photo} label={label} />
              <span>
                {label}
                {email && label !== email ? <small>{email}</small> : null}
              </span>
            </div>
            <Menu.Separator />
            <Menu.Item icon={<EditIcon />} onClick={edit}>
              Edit profile
            </Menu.Item>
            {signOut && (
              <>
                <Menu.Separator />
                <Menu.Item icon={<ArrowLeftIcon />} onClick={signOut}>
                  Sign out
                </Menu.Item>
              </>
            )}
          </Menu.Content>
        </Menu>
      )}
      {open && (
        <Dialog.Root
          open
          onOpenChange={(v) => {
            if (!v && !busy) close();
          }}
        >
          <DialogFrame
            id="personal-profile-dialog"
            title="Edit profile"
            onClose={close}
            closeDisabled={busy}
          >
            <form
              className="personal-form"
              onSubmit={(event) => {
                event.preventDefault();
                void act(async () => {
                  save(
                    await request<PersonalProfile>(
                      "/api/workspace/profile",
                      "PUT",
                      { name, photo },
                    ),
                  );
                  close();
                });
              }}
            >
              <div className="personal-summary">
                <Avatar photo={photo} label={name || label} />
                {/* design-system: native input: The Change photo button opens the browser file picker. */}
                <input
                  ref={picker}
                  type="file"
                  hidden
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file)
                      void act(async () => setPhoto(await resize(file)));
                  }}
                />
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => picker.current?.click()}
                >
                  Change photo
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={!photo || busy}
                  onClick={() => setPhoto(null)}
                >
                  Remove
                </Button>
              </div>
              <Input
                label="Full name"
                autoComplete="name"
                value={name}
                maxLength={100}
                required
                onChange={(event) => setName(event.target.value)}
              />
              {error && <p role="alert">{error}</p>}
              <div className="actions">
                <Button type="button" disabled={busy} onClick={close}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!name.trim() || busy}
                >
                  Save changes
                </Button>
              </div>
            </form>
          </DialogFrame>
        </Dialog.Root>
      )}
    </>
  );
}
