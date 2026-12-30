import {
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
} from "../src/models.ts";

/** The logo of the company that makes a model. */
export function ModelMark({ model }: { model: ModelId }) {
  const provider = modelProvider(model);
  return provider === "openai" ? (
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
  );
}

export function ModelLabel({ model }: { model: ModelId }) {
  return (
    <span className="model-label">
      <ModelMark model={model} />
      <span>
        {MODELS[model].name} ({PROVIDERS[modelProvider(model)]})
      </span>
    </span>
  );
}
