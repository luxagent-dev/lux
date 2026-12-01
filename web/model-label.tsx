import {
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
} from "../src/models.ts";

export function ModelLabel({ model }: { model: ModelId }) {
  const provider = modelProvider(model);
  return (
    <span className="model-label">
      {provider === "openai" ? (
        <>
          <img
            className="model-provider-mark model-provider-mark-openai model-provider-mark-light"
            src="/model-providers/openai-black.svg"
            width="16"
            height="16"
            alt=""
          />
          <img
            className="model-provider-mark model-provider-mark-openai model-provider-mark-dark"
            src="/model-providers/openai-white.svg"
            width="16"
            height="16"
            alt=""
          />
        </>
      ) : (
        <img
          className="model-provider-mark"
          src={
            provider === "anthropic"
              ? "/model-providers/claude.svg"
              : "/model-providers/gemini.png"
          }
          width="16"
          height="16"
          alt=""
        />
      )}
      <span>
        {MODELS[model].name} ({PROVIDERS[provider]})
      </span>
    </span>
  );
}
