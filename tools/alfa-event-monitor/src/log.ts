export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

export interface Logger {
  readonly info: (event: string, fields?: LogFields) => void;
  readonly warn: (event: string, fields?: LogFields) => void;
  readonly error: (event: string, fields?: LogFields) => void;
}

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const MAX_VALUE = 200;

/** Replaces the known secrets and anything shaped like a bearer credential. */
export const makeRedactor = (secrets: ReadonlyArray<string>) => {
  const known = secrets.filter((secret) => secret.length >= 8);
  return (text: string): string => {
    let out = text.replace(BEARER, "Bearer [redacted]");
    for (const secret of known) out = out.split(secret).join("[redacted]");
    return out;
  };
};

/**
 * Logs one JSON object per line with only the fields a caller names. Free text such as thread
 * titles, message bodies and response bodies never goes through here; callers pass ids, counts
 * and short codes.
 */
export const makeLogger = (
  write: (line: string) => void,
  redact: (text: string) => string,
  now: () => Date,
): Logger => {
  const emit = (level: string, event: string, fields: LogFields = {}) => {
    const clean: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      clean[key] = typeof value === "string" ? redact(value).slice(0, MAX_VALUE) : value;
    }
    write(JSON.stringify({ at: now().toISOString(), level, event, ...clean }));
  };
  return {
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
};
