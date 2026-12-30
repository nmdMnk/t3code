import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

/** Mount it per question, so the name starts empty. */
export function NewChangelistDialog(props: {
  readonly paths: ReadonlyArray<string>;
  readonly onCreate: (name: string) => void;
  readonly onClose: () => void;
}) {
  const [path, ...others] = props.paths;
  const gt = useGT();
  const [name, setName] = useState("");
  const trimmed = name.trim();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {/* The row it came from moves away, and focus would land on the Update button. */}
      <DialogPopup finalFocus={false}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed !== "") props.onCreate(trimmed);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New changelist</T>
            </DialogTitle>
            <DialogDescription>
              {others.length === 0
                ? gt`${{ path }} moves to it.`
                : gt`${{ count: props.paths.length }} files move to it.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label={gt`Changelist name`}
              placeholder={gt`Changelist name`}
            />
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={trimmed === ""}>
              <T>Create</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
