import * as fs from "node:fs";
import * as path from "node:path";

import { READ_ONLY_SCOPE } from "./oauth.ts";
import {
  assertPrivateFile,
  defaultMonitorHome,
  PrivateFileError,
  realOps,
  writePrivateFile,
  type PrivateFileOps,
} from "./private-file.ts";

/** A bearer token is renewed by a person approving again, so a token this close to expiry is not used. */
const EXPIRY_MARGIN_MS = 60_000;
const MAX_CREDENTIAL_BYTES = 16 * 1024;

export interface StoredCredential {
  readonly version: 1;
  /** The server origin the token was issued by and may be sent to. */
  readonly issuer: string;
  /** The MCP resource the token is bound to. */
  readonly resource: string;
  readonly scope: typeof READ_ONLY_SCOPE;
  readonly accessToken: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export class CredentialError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "CredentialError";
    this.code = code;
  }
}

export const defaultCredentialFile = (env: Readonly<Record<string, string | undefined>>) =>
  path.join(defaultMonitorHome(env), "credential.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const KEYS = new Set([
  "version",
  "issuer",
  "resource",
  "scope",
  "accessToken",
  "issuedAt",
  "expiresAt",
]);

const parseCredential = (raw: unknown): StoredCredential => {
  if (!isRecord(raw) || raw.version !== 1) throw new CredentialError("credential_malformed");
  if (!Object.keys(raw).every((key) => KEYS.has(key))) {
    throw new CredentialError("credential_malformed");
  }
  const { issuer, resource, scope, accessToken, issuedAt, expiresAt } = raw;
  if (
    typeof issuer !== "string" ||
    typeof resource !== "string" ||
    typeof accessToken !== "string" ||
    accessToken.trim() === "" ||
    typeof issuedAt !== "string" ||
    typeof expiresAt !== "string" ||
    !Number.isFinite(Date.parse(issuedAt)) ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    throw new CredentialError("credential_malformed");
  }
  // Checked again on read: a file edited to hold a broader grant is refused, not trusted.
  if (scope !== READ_ONLY_SCOPE) throw new CredentialError("credential_scope_not_read_only");
  return { version: 1, issuer, resource, scope, accessToken, issuedAt, expiresAt };
};

export const saveCredential = (
  file: string,
  credential: StoredCredential,
  ops: PrivateFileOps = realOps,
) => {
  parseCredential(credential);
  writePrivateFile(file, `${JSON.stringify(credential)}\n`, ops);
};

export interface CredentialStatus {
  readonly state:
    | "absent"
    | "usable"
    | "expired"
    | "unsafe_permissions"
    | "malformed"
    | "scope_not_read_only"
    | "wrong_resource";
  readonly issuer?: string;
  readonly expiresAt?: string;
  /** Whole days left; absent unless usable. Never the token. */
  readonly daysLeft?: number;
}

/**
 * Reads the credential only if every check passes: private file, exact read-only scope, bound to the
 * resource the caller is about to contact, and not (nearly) expired. Throws a coded error otherwise;
 * a message never contains the token.
 */
export const readCredential = (
  file: string,
  options: { readonly resource: string; readonly now: Date; readonly ops?: PrivateFileOps },
): StoredCredential => {
  const ops = options.ops ?? realOps;
  let stat: fs.Stats;
  try {
    stat = assertPrivateFile(file, ops);
  } catch (error) {
    if (error instanceof PrivateFileError) {
      throw new CredentialError(
        error.code === "file_not_found" ? "credential_absent" : `credential_${error.code}`,
      );
    }
    throw error;
  }
  if (stat.size > MAX_CREDENTIAL_BYTES) throw new CredentialError("credential_malformed");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  } catch {
    throw new CredentialError("credential_malformed");
  }
  const credential = parseCredential(raw);
  if (credential.resource !== options.resource)
    throw new CredentialError("credential_wrong_resource");
  if (Date.parse(credential.expiresAt) - EXPIRY_MARGIN_MS <= options.now.getTime()) {
    throw new CredentialError("credential_expired");
  }
  return credential;
};

const STATUS_BY_CODE: Readonly<Record<string, CredentialStatus["state"]>> = {
  credential_absent: "absent",
  credential_expired: "expired",
  credential_malformed: "malformed",
  credential_scope_not_read_only: "scope_not_read_only",
  credential_wrong_resource: "wrong_resource",
};

export const credentialStatus = (
  file: string,
  options: { readonly resource: string; readonly now: Date; readonly ops?: PrivateFileOps },
): CredentialStatus => {
  try {
    const credential = readCredential(file, options);
    return {
      state: "usable",
      issuer: credential.issuer,
      expiresAt: credential.expiresAt,
      daysLeft: Math.floor((Date.parse(credential.expiresAt) - options.now.getTime()) / 86_400_000),
    };
  } catch (error) {
    if (!(error instanceof CredentialError)) throw error;
    return { state: STATUS_BY_CODE[error.code] ?? "unsafe_permissions" };
  }
};

export const deleteCredential = (file: string) => {
  fs.rmSync(path.resolve(file), { force: true });
};
