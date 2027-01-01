import { useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Button } from "../arc/button.tsx";
import { DialogFrame } from "./dialog.tsx";

/** Shown in the gallery at /design?screen=dialog. */
export default function DialogExample() {
  const [open, setOpen] = useState(true);
  const [name, setName] = useState("Checkout");
  const close = () => setOpen(false);
  return (
    <>
      <h1>{name}</h1>
      <Button onClick={() => setOpen(true)}>Rename</Button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <DialogFrame
          id="rename-dialog"
          title="Rename agent"
          onClose={close}
          footer={
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form="rename-form">
                Save
              </Button>
            </>
          }
        >
          <form
            id="rename-form"
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("name");
              if (typeof value === "string") setName(value);
              close();
            }}
          >
            <Input label="Name" name="name" defaultValue={name} required />
          </form>
        </DialogFrame>
      </Dialog.Root>
    </>
  );
}
