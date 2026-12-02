# Cloudflare Builds boundary for ALFA T3

Owner-authorized 2026-12-02. Minimal API-first boundary inside the existing control tower; no new platform,
server, scheduler, MCP integration, live T3 installation or dependency. Existing Shadow/OAuth/billing code is unchanged.
Website task: inonalfa/alfa-ai-website#19; incident build ecdb3425-98f6-42cc-ad17-3bda8774081b.

Only account c48a00b3a5d2f7c5f5511edf9879d411 and Worker alfa-ai-site are admitted. The token is account-wide CI Edit,
so application restrictions matter: there is no generic HTTP method, settings write, token export, deploy, DNS, Access,
billing, other Worker mutation or deploy-hook operation. Root controller holds the credential; children receive only
sanitized evidence. Account administrators and other processes running as the same OS user remain outside this boundary.

## Credential

Create a **user-owned** ALFA-T3-Builds token with Account / Workers Builds Configuration / Edit (Read is covered by Edit)
and Workers Scripts / Read, restricted to the one account. Owner supplied expiry: 2027-01-01. No DNS, billing or Scripts Edit.
Current [Cloudflare setup guide](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/) uses these dashboard
permission names; endpoint schemas call the CI permission Workers CI Write/Read. Account-owned tokens are unsupported.

Run provision-token.ps1 in Windows PowerShell as the actual owner. Hidden Read-Host input keeps the token out of command
history/chat. It stores DPAPI CurrentUser ciphertext at
C:\Users\USER\AppData\Local\ALFA-T3\cloudflare-secrets\ALFA-T3-Builds.dpapi with an owner-only protected ACL.
-VerifyOnly decrypts to a SecureString for validation and prints no value. Existing tokens are never overwritten.
The API CLI reuses the monitor's private-file ACL verifier before decryption; plaintext exists only in the controller
process and its short-lived local decryption child, captured through a pipe, never an agent handoff or environment value.
Do not run decryption code manually or place this file in Git, T3 userdata, logs or a shared folder. No 1Password setup exists
in the inventoried ALFA tool package; no new vault or paid service is required. OS-local DPAPI protects at rest, not against
another process with the same Windows identity. Renewal/revocation remains an owner action.

## Operations (Node 24+; from repository root)

```
node tools/alfa-control-tower/src/cloudflare/cli.mjs inspect
node tools/alfa-control-tower/src/cloudflare/cli.mjs build --id <build-uuid>
node tools/alfa-control-tower/src/cloudflare/cli.mjs logs --id <build-uuid>
node tools/alfa-control-tower/src/cloudflare/cli.mjs trigger --sha <reviewed-40-hex-sha>
node tools/alfa-control-tower/src/cloudflare/cli.mjs trigger --sha <reviewed-40-hex-sha> --execute
```

Trigger defaults to dry-run. Before any POST it checks the actual named Worker's tag, exact Git repository/branch,
commands/root, four non-secret build variables, single trigger and its filters, workers.dev/previews OFF and no custom
domain. Unknown flags including ALFA_PROD_DEPLOY refuse. No config is repaired silently. The owner/controller must supply
the independently reviewed SHA; the adapter additionally pins one exact website SHA in APPROVED_BUILD_SHA. Changing that
pin requires source review. An active provider build prevents a new trigger. The provider API selects the exact commit using
[branch and commit_hash](https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/create_build/).
It does not override WORKERS_CI_COMMIT_SHA, Git HEAD or any build environment variable. Provider-generated SHA equality
must still pass the repository guard. There is no weaker hook exception.

GET transient errors retry at most twice (250/500ms), each request times out after10s, redirects and oversized responses
are refused. POST is never retried. A private exclusive intent file is created before POST; timeout/ambiguous result keeps
the SHA reserved. Inspect provider records and hand off an ambiguous request, never delete the intent to replay blindly.
Private audit contains operation/time/SHA/build ID/outcome only and refuses at128KiB; no automated deletion/rotation.
Log output deliberately extracts SHA/context refusal/checkout/build-only evidence, not arbitrary build output or secrets.
Concurrent dashboard writers are outside the API's atomic guarantees: keep configuration frozen during the reviewed run.

## Incident and rollout

Read-only provider record confirms deploy_hook and empty commit_hash for ecdb3425. Original Git HEAD was not logged and
is unknown; no missing/short/full SHA guess is presented as evidence. The prior repository error failed closed as intended.
Source guard diagnostics are being added separately on website PR71; no metadata acceptance relaxation is needed.
First validate read-only, then dry-run, independent source review and one authorized exact-SHA BUILD-ONLY trigger.
Successful API creation is not successful build, artifact acceptance or release acceptance.

Owner rejects temporary apex Access: leave Worker unbound, previews OFF and activation absent until approved public
cutover. Staging protection remains unchanged. Initial dashboard version c6af4e06 is not verified as a safe rollback page.
No activation, domain attachment or replacement of existing projects is implemented here. The separate Wrangler pipeline
retains build/artifact/runtime/exact-SHA gates. Larger T3 integration and MCP do not block website release work.
