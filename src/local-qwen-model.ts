// The self-hosted model ids. Kept free of imports so the aggregate can use it without a cycle.
// Add a new id when the farm changes model and never remove an old one: earlier usage is stored under the id that
// was current then, and must stay recognised as local. "Local Qwen" is the stored account identity, whatever runs.
export const LOCAL_MODELS: readonly string[] = ["muse-glimmer-1.5", "qwen3.8-flash-next"];
/** Shown while the farm cannot be asked what it serves. */
export const CURRENT_LOCAL_MODEL = LOCAL_MODELS[0]!;
export const LOCAL_QWEN_ACCOUNT = "Local Qwen";

export function isLocalQwenModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase().replace(/^(?:codex|claude)\//, "").replace(/^qwen\//, "");
  return LOCAL_MODELS.includes(normalized);
}
