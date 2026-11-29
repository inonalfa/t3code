export const REDACTED = "[REDACTED]";

const WHOLE: ReadonlyArray<RegExp> = [
  /sk-ant-[A-Za-z0-9_-]{6,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
];

/** Keeps the variable or field name and drops the value. */
const KEEP_NAME: ReadonlyArray<RegExp> = [
  /\b(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)(\s*[=:]\s*)["']?[^\s"',}]+/g,
  /("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)"?\s*[:=]\s*)"[^"]{6,}"/gi,
];

export function redactText(text: string): string {
  let out = text;
  for (const pattern of WHOLE) out = out.replace(pattern, REDACTED);
  out = out.replace(KEEP_NAME[0]!, `$1$2${REDACTED}`);
  out = out.replace(KEEP_NAME[1]!, `$1"${REDACTED}"`);
  return out;
}

export function containsSecret(text: string): boolean {
  return redactText(text) !== text;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item);
    return out as T;
  }
  return value;
}
