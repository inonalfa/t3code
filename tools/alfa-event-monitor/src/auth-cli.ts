import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  CredentialError,
  credentialStatus,
  defaultCredentialFile,
  deleteCredential,
  readCredential,
  saveCredential,
} from "./credential-store.ts";
import { discover, OAuthFlowError, revokeToken, runLogin } from "./oauth-flow.ts";
import { READ_ONLY_SCOPE } from "./oauth.ts";
import { PrivateFileError, realOps, type PrivateFileOps } from "./private-file.ts";

const USAGE = `Read-only sign-in for the ALFA event monitor. It never approves for you.

  node src/auth-cli.ts discover [--mcp-url URL]
  node src/auth-cli.ts login    [--mcp-url URL] [--credential-file PATH] [--timeout-sec N]
  node src/auth-cli.ts status   [--mcp-url URL] [--credential-file PATH]
  node src/auth-cli.ts logout   [--mcp-url URL] [--credential-file PATH] [--local-only]

  discover  Two unauthenticated GETs of the server's OAuth metadata. Registers nothing.
  login     Prints a URL. YOU open it in T3 Code and approve "Read only". A one-shot listener on
            127.0.0.1 (random port, open only while this command runs) receives the redirect.
  status    Whether a usable read-only credential is stored. Never prints the token.
  logout    Ends the session at the server (unless --local-only) and deletes the stored credential.

--mcp-url defaults to $T3_MONITOR_MCP_URL, and must be https://HOST/mcp (http only on loopback).
The credential file defaults to $T3_MONITOR_CREDENTIAL_FILE, else <monitor home>/credential.json
(<monitor home> is $ALFA_EVENT_MONITOR_HOME, else ~/.alfa-event-monitor). It is readable by your
OS account only, and is refused anywhere inside a git worktree.
Exit: 0 ok, 1 bad usage, 2 refused or failed (a short code is printed, never a secret).
`;

/** Fixed guidance per failure code. Never built from anything the server sent. */
const HINTS: Readonly<Record<string, string>> = {
  callback_timeout:
    "No redirect reached the listener. If the T3 page showed an error, the approval was refused there and nothing was issued. 'That pairing code cannot grant this access' means the page sent an access level the code does not cover: see the approval steps printed by login.",
  token_scope_not_exact_read_only:
    "The server issued more than read-only access. The token was refused and not stored (see diagnostics.revocation). On the approval page, click 'Read only' yourself and check the button says 'Approve Read only' before approving.",
  token_refresh_token_present:
    "The server also issued a refresh token, which this tool does not accept. The token was refused and not stored.",
  authorization_access_denied: "The approval was denied in T3 Code. Nothing was issued.",
};

/** What a person must do on the approval page. Printed with the URL and kept under test. */
export const APPROVAL_STEPS = [
  "Open this address yourself, sign in to T3 Code, and approve it as READ ONLY. Decline anything broader.",
  "On the approval page:",
  '  1. If it asks for a pairing code, paste one. The page may then switch the level to "Auto" by itself.',
  '  2. Click the "Read only" option YOURSELF, after pasting the code.',
  '  3. Check the button says "Approve Read only". If it says Auto, Edits, Supervised or Full, do NOT approve.',
  'A code made with "t3 auth pairing create --scope orchestration:read --ttl 5m" can only grant Read only.',
  "A code with the default scopes can grant every level, so your choice on the page is the only guard.",
].join("\n");

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export interface AuthCliDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly ops: PrivateFileOps;
  readonly callbackTimeoutMs?: number;
}

const realDeps: AuthCliDeps = { fetch, now: () => new Date(), ops: realOps };

export const runAuthCli = async (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  deps: AuthCliDeps = realDeps,
): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        "mcp-url": { type: "string" },
        "credential-file": { type: "string" },
        "timeout-sec": { type: "string" },
        "local-only": { type: "boolean" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : "bad arguments"}\n\n${USAGE}`);
    return 1;
  }
  const [command, ...rest] = parsed.positionals;
  const { values } = parsed;
  if (values.help === true || command === undefined || rest.length > 0) {
    io.err(USAGE);
    return values.help === true ? 0 : 1;
  }
  const mcpUrl = values["mcp-url"] ?? env.T3_MONITOR_MCP_URL ?? "";
  if (mcpUrl === "") {
    io.err(`Give --mcp-url or set T3_MONITOR_MCP_URL\n\n${USAGE}`);
    return 1;
  }
  const credentialFile = path.resolve(
    values["credential-file"] ?? env.T3_MONITOR_CREDENTIAL_FILE ?? defaultCredentialFile(env),
  );
  const timeoutSec = values["timeout-sec"] === undefined ? 180 : Number(values["timeout-sec"]);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 900) {
    io.err(`--timeout-sec must be an integer from 10 to 900\n\n${USAGE}`);
    return 1;
  }
  const http = { fetch: deps.fetch, timeoutMs: 15_000 };
  const print = (value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`);
  const refuse = (error: unknown) => {
    const code =
      error instanceof OAuthFlowError ||
      error instanceof CredentialError ||
      error instanceof PrivateFileError
        ? error.code
        : "unexpected_error";
    const flow = error instanceof OAuthFlowError ? error : undefined;
    print({
      ok: false,
      code,
      ...(flow?.stage === undefined ? {} : { stage: flow.stage }),
      ...(flow?.diagnostics === undefined ? {} : { diagnostics: flow.diagnostics }),
      ...(HINTS[code] === undefined ? {} : { hint: HINTS[code] }),
    });
    return 2;
  };

  try {
    switch (command) {
      case "discover": {
        const found = await discover(mcpUrl, http);
        print({
          ok: true,
          issuer: found.issuer,
          scope: READ_ONLY_SCOPE,
          pkce: "S256",
          dynamicRegistration: true,
          issParameter: true,
          revocation: found.revocationEndpoint !== null,
          note: "metadata only; nothing was registered or approved",
        });
        return 0;
      }
      case "login": {
        // A new sign-in replaces the stored token; the old one stays valid at the server until it
        // expires, so it is read first and ended once the new one is safely stored.
        let previous: string | null = null;
        if (fs.existsSync(credentialFile)) {
          try {
            previous = readCredential(credentialFile, {
              resource: `${new URL(mcpUrl).origin}/mcp`,
              now: new Date(0),
              ops: deps.ops,
            }).accessToken;
          } catch {
            previous = null;
          }
        }
        const issued = await runLogin(mcpUrl, {
          ...http,
          now: deps.now,
          callbackTimeoutMs: deps.callbackTimeoutMs ?? timeoutSec * 1000,
          announce: (url) =>
            io.err(
              `${APPROVAL_STEPS}\n\n${url}\n\nWaiting up to ${timeoutSec}s for the redirect on 127.0.0.1...\n`,
            ),
        });
        saveCredential(
          credentialFile,
          {
            version: 1,
            issuer: issued.issuer,
            resource: issued.resource,
            scope: READ_ONLY_SCOPE,
            accessToken: issued.accessToken,
            issuedAt: deps.now().toISOString(),
            expiresAt: issued.expiresAt,
          },
          deps.ops,
        );
        const previousCredential =
          previous === null
            ? "none"
            : previous === issued.accessToken
              ? "none"
              : issued.revocationEndpoint === null
                ? "server_offers_no_revocation"
                : (await revokeToken(issued.revocationEndpoint, previous, http))
                  ? "revoked"
                  : "revocation_failed";
        print({
          ok: true,
          stored: true,
          scope: READ_ONLY_SCOPE,
          expiresAt: issued.expiresAt,
          previousCredential,
          note: "the token was written to a file only your OS account can read; it is not printed",
        });
        return 0;
      }
      case "status": {
        const resource = `${new URL(mcpUrl).origin}/mcp`;
        print({
          ok: true,
          ...credentialStatus(credentialFile, { resource, now: deps.now(), ops: deps.ops }),
        });
        return 0;
      }
      case "logout": {
        let revoked: boolean | "skipped" = "skipped";
        if (values["local-only"] !== true && fs.existsSync(credentialFile)) {
          const resource = `${new URL(mcpUrl).origin}/mcp`;
          try {
            const credential = readCredential(credentialFile, {
              resource,
              now: new Date(0),
              ops: deps.ops,
            });
            const found = await discover(mcpUrl, http);
            revoked =
              found.revocationEndpoint === null
                ? false
                : await revokeToken(found.revocationEndpoint, credential.accessToken, http);
          } catch {
            revoked = false;
          }
        }
        deleteCredential(credentialFile);
        print({ ok: true, deletedLocal: true, revokedAtServer: revoked });
        return 0;
      }
      default:
        io.err(`Unknown command\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    return refuse(error);
  }
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runAuthCli(process.argv.slice(2), process.env, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 2;
    },
  );
}
