import { SECRET_TOKEN_PATTERN, PRIVATE_KEY_BLOCK_PATTERN } from "./secret-patterns.js";
import { ROUTING } from "./review-policy.js";

const routingLabels: ReadonlySet<string> = new Set(Object.values(ROUTING));

export function createSecretRedactor(env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const values = [...new Set(Object.entries(env)
    .filter(([name, value]) => /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(name) && value !== undefined && value.trim().length > 0)
    .flatMap(([, value]) => value === undefined ? [] : [value, value.trim(), JSON.stringify(value).slice(1, -1)]))].sort((left, right) => right.length - left.length);
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const marker = "[REDACTED]";
  const alternatives = [PRIVATE_KEY_BLOCK_PATTERN.source, ...values.filter(value => !marker.startsWith(value)).map(escape), "\\[REDACTED\\]", ...values.filter(value => marker.startsWith(value)).map(escape), SECRET_TOKEN_PATTERN.source];
  const pattern = new RegExp(alternatives.map(alternative => "(?:" + alternative + ")").join("|"), "g");
  return text => text.replace(pattern, "[REDACTED]");
}

export function redactedJson(value: unknown): string {
  const redact = createSecretRedactor();
  const languageArrays = new WeakSet<object>();
  return JSON.stringify(value, function (this: unknown, key, item: unknown) {
    if (key === "detectedLanguages" && Array.isArray(item) && item.every(language => typeof language === "string" && ["typescript", "python", "go", "php"].includes(language))) languageArrays.add(item);
    if (Array.isArray(this) && languageArrays.has(this)) return item;
    if (typeof item !== "string") return item;
    if (key === "routingDecision" && routingLabels.has(item)) return item;
    if (["status", "ruleId", "category", "kind", "language", "tier", "recommendedTier"].includes(key)) return item;
    if (key === "runId" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item)) return item;
    if (["sourceTreeHash", "gitHead", "baseCommit", "mergeBase", "requestedHead", "verifiedHead"].includes(key) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item)) return item;
    if (["schemaVersion", "nodeVersion", "toolVersion"].includes(key) && /^v?\d+\.\d+\.\d+$/.test(item)) return item;
    if (["timestamp", "generatedAt"].includes(key) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item)) return item;
    return redact(item);
  }, 2);
}

export function redactReportStrings<T>(report: T): T {
  return JSON.parse(redactedJson(report)) as T;
}
