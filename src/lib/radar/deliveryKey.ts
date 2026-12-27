const GENERIC_MODEL_NAMES = ["gemini", "qwen", "claude", "gpt"];

/** Two official articles about the same models get the same key, so only one is sent. */
export function buildReleaseDeliveryKey(
  provider: string,
  modelNames: string[],
  title: string,
): string {
  const normalizedProvider = normalizePart(provider);
  const ignored = new Set([normalizedProvider, ...GENERIC_MODEL_NAMES]);
  const models = [...new Set(modelNames.map(normalizePart))]
    .filter((name) => name && !ignored.has(name))
    .sort();
  return `${normalizedProvider}:${models.length > 0 ? models.join("|") : normalizePart(title)}`;
}

function normalizePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
