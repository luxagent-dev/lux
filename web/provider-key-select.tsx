import { useEffect, useState } from "react";
import { modelProvider, type ModelId } from "../src/models.ts";
import type { SavedProviderKey } from "../src/provider-key-storage.ts";
import type { RequestFn } from "./model.ts";
import { NativeSelect } from "./ui.tsx";
import { Button } from "@cloudflare/kumo/components/button";
export function ProviderKeySelect({
  model,
  value,
  change,
  request,
  disabled = false,
  inheritLabel = "Use my default",
  keys: provided,
}: {
  model?: ModelId;
  value?: string | null;
  change: (value: string | null) => void;
  request: RequestFn;
  disabled?: boolean;
  inheritLabel?: string;
  keys?: SavedProviderKey[];
}) {
  const [catalog, setCatalog] = useState<SavedProviderKey[]>(provided || []);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (provided) {
      setCatalog(provided);
      return;
    }
    let active = true;
    request<{ keys: SavedProviderKey[] }>("/api/account/provider-keys")
      .then((v) => {
        if (active) {
          setCatalog(v.keys);
          setError("");
        }
      })
      .catch(() => {
        if (active) setError("Could not load billing accounts.");
      });
    return () => {
      active = false;
    };
  }, [request, provided, retry]);
  const keys = catalog.filter((k) => k.provider === modelProvider(model));
  const selected = keys.find((k) => k.id === value),
    defaultKey = keys.find((k) => k.isDefault);
  return (
    <div className="billing-key-choice">
      <label className="model-choice">
        Billing account
        <NativeSelect
          aria-label="Billing account"
          value={value || ""}
          disabled={disabled}
          onChange={(event) => change(event.target.value || null)}
        >
          <option value="">
            {inheritLabel}
            {defaultKey && inheritLabel === "Use my default"
              ? ` (${defaultKey.name})`
              : ""}
          </option>
          {value && !selected ? (
            <option value={value}>{value} (unavailable)</option>
          ) : null}
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}
              {!k.validated ? " (needs validation)" : ""}
            </option>
          ))}
        </NativeSelect>
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}{" "}
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => setRetry((v) => v + 1)}
          >
            Retry
          </Button>
        </p>
      ) : null}
    </div>
  );
}
