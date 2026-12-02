const ACCOUNT = "c48a00b3a5d2f7c5f5511edf9879d411";
const WORKER = "alfa-ai-site";
const BRANCH = "release/prod";
export const APPROVED_BUILD_SHA = "6b3406083f7daae34e571c90ff4eff97732b8f6c";
const BUILD = "node ops/production/build.mjs";
const DEPLOY = "node ops/production/deploy.mjs";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const VARIABLES = {
  ALFA_PROD_CLOUD_BUILD: "alfa-ai-site",
  NODE_VERSION: "22",
  NODE_OPTIONS: "--max-old-space-size=4096",
  NEXT_TELEMETRY_DISABLED: "1",
};
const refuse = (code) => {
  throw new Error(code);
};
const uuid = (value) =>
  UUID.test(value ?? "") ? value : refuse("invalid_uuid");
const object = (value) =>
  value && typeof value === "object" && !Array.isArray(value);

export function assertTrigger(trigger, tag) {
  const repo = trigger?.repo_connection;
  if (
    !object(trigger) ||
    trigger.external_script_id !== tag ||
    trigger.deleted_on ||
    !UUID.test(trigger.trigger_uuid ?? "") ||
    trigger.build_command !== BUILD ||
    trigger.deploy_command !== DEPLOY ||
    trigger.root_directory !== "/" ||
    JSON.stringify(trigger.branch_includes) !== JSON.stringify([BRANCH]) ||
    (trigger.branch_excludes?.length ?? 0) !== 0 ||
    repo?.provider_type !== "github" ||
    repo.provider_account_name !== "inonalfa" ||
    repo.repo_name !== "alfa-ai-website" ||
    repo.deleted_on
  )
    refuse("unexpected_trigger_configuration");
}
const ACTIVATION = "ALFA_PROD_DEPLOY";
const APEX = "alfa-ai.co.il";
/**
 * Exactly the four reviewed build variables, optionally plus the activation pin ALFA_PROD_DEPLOY, which is accepted only
 * when it equals APPROVED_BUILD_SHA (non-secret). Returns whether the pin is present (activation armed).
 */
export function assertVariables(variables) {
  if (!object(variables)) refuse("unexpected_build_variables");
  const activated = Object.hasOwn(variables, ACTIVATION);
  if (
    Object.keys(variables).length !==
    Object.keys(VARIABLES).length + (activated ? 1 : 0)
  )
    refuse("unexpected_build_variables");
  for (const [key, value] of Object.entries(VARIABLES))
    if (variables[key]?.value !== value || variables[key]?.is_secret !== false)
      refuse("unexpected_build_variables");
  if (
    activated &&
    (variables[ACTIVATION]?.value !== APPROVED_BUILD_SHA ||
      variables[ACTIVATION]?.is_secret !== false)
  )
    refuse("activation_pin_not_reviewed_sha");
  return activated;
}
export function buildEvidence(build, tag) {
  if (!object(build) || build.trigger?.external_script_id !== tag)
    refuse("foreign_build");
  const m = build.build_trigger_metadata;
  if (
    !object(m) ||
    m.provider_type !== "github" ||
    m.provider_account_name !== "inonalfa" ||
    m.repo_name !== "alfa-ai-website" ||
    m.branch !== BRANCH
  )
    refuse("foreign_build_metadata");
  return {
    buildId: uuid(build.build_uuid),
    status: build.status ?? null,
    outcome: build.build_outcome ?? null,
    commitSha:
      typeof m.commit_hash === "string" ? m.commit_hash.slice(0, 128) : null,
    source: m.build_trigger_source ?? null,
  };
}

// Deliberately return only SHA/refusal evidence, never arbitrary build output or environment maps.
export function diagnosticLines(logs) {
  const lines = Array.isArray(logs) ? logs : logs?.lines;
  if (!Array.isArray(lines)) refuse("unexpected_log_schema");
  const result = [];
  for (const item of lines) {
    const line =
      typeof item === "string"
        ? item
        : Array.isArray(item)
          ? item[1]
          : (item?.message ?? item?.line);
    if (typeof line !== "string") continue;
    const evidence = line.match(/PRODUCTION_CONTEXT_EVIDENCE (\{[^\n]*\})/);
    if (evidence) {
      try {
        const value = JSON.parse(evidence[1]);
        result.push({
          gitHead: SHA.test(value.gitHead) ? value.gitHead : null,
          providerCommitSha: /^[a-zA-Z0-9/_:.-]{1,128}$/.test(
            value.providerCommitSha ?? "",
          )
            ? value.providerCommitSha
            : null,
          providerCommitShaLength: Number.isSafeInteger(
            value.providerCommitShaLength,
          )
            ? value.providerCommitShaLength
            : null,
        });
      } catch {
        refuse("invalid_context_evidence");
      }
    }
    const checkout = line.match(/HEAD is now at ([a-f0-9]{7,40})\b/);
    if (checkout) result.push({ checkout: checkout[1] });
    if (
      line.includes(
        "WORKERS_CI_COMMIT_SHA must equal the checked-out 40-hex HEAD",
      )
    )
      result.push({ refused: "sha_mismatch" });
    if (line.includes("BUILD-ONLY: public artifact verified;"))
      result.push({ buildOnlyVerified: true });
  }
  return result;
}

export function createCloudflareBuilds({
  token,
  fetchImpl = fetch,
  audit,
  reserve,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{20,512}$/.test(token))
    refuse("invalid_credential");
  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/`;
  async function request(route, body, includeInfo = false, method) {
    // Routes are constructed only by this closure; no arbitrary endpoint/method API is exported.
    const verb = method ?? (body ? "POST" : "GET");
    const write = verb !== "GET";
    for (let attempt = 0; attempt < (write ? 1 : 3); attempt++) {
      let response;
      try {
        response = await fetchImpl(base + route, {
          method: verb,
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        refuse(
          write
            ? `${verb === "POST" ? "trigger" : "write"}_ambiguous_do_not_retry`
            : "read_transport_failed",
        );
      }
      if (
        !write &&
        [429, 500, 502, 503, 504].includes(response.status) &&
        attempt < 2
      ) {
        await sleep(250 * (attempt + 1));
        continue;
      }
      if (!response.ok)
        refuse(
          `cloudflare_http_${response.status}${write ? (verb === "POST" ? "_trigger_not_replayed" : "_write_not_replayed") : ""}`,
        );
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) refuse("response_too_large");
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        refuse("invalid_api_json");
      }
      if (json.success !== true || json.result === undefined)
        refuse("cloudflare_api_refused");
      return includeInfo
        ? { items: json.result, info: json.result_info }
        : json.result;
    }
  }
  async function worker() {
    const scripts = await request("workers/scripts");
    if (!Array.isArray(scripts)) refuse("unexpected_workers_schema");
    const matches = scripts.filter((s) => s.id === WORKER);
    if (matches.length !== 1 || !/^[a-f0-9]{32}$/.test(matches[0].tag ?? ""))
      refuse("approved_worker_missing");
    return matches[0].tag;
  }
  async function preflight() {
    const tag = await worker();
    const config = await request(`builds/workers/${tag}`);
    if (
      config?.script_tag !== tag ||
      config.previews_enabled !== false ||
      config.git_repository?.provider_type !== "github" ||
      config.git_repository?.provider_account_name !== "inonalfa" ||
      config.git_repository?.repo_name !== "alfa-ai-website" ||
      config.git_repository?.branch !== BRANCH ||
      config.production_settings?.build_command !== BUILD ||
      config.production_settings?.deploy_command !== DEPLOY ||
      config.production_settings?.root_directory !== "/"
    )
      refuse("unexpected_worker_build_settings");
    const configActivated = assertVariables(
      config.production_settings.environment_variables,
    );
    const subdomain = await request(`workers/scripts/${WORKER}/subdomain`);
    if (subdomain?.enabled !== false || subdomain.previews_enabled !== false)
      refuse("public_worker_endpoint_enabled");
    const domains = await request("workers/domains");
    // After the authorized public cutover only the apex may name this Worker; anything else refuses.
    if (
      !Array.isArray(domains) ||
      domains.some((d) => d.service === WORKER && d.hostname !== APEX)
    )
      refuse("worker_has_domain");
    const triggers = await request(`builds/workers/${tag}/triggers`);
    if (!Array.isArray(triggers) || triggers.length !== 1)
      refuse("unexpected_trigger_count");
    const trigger = triggers[0];
    assertTrigger(trigger, tag);
    const activated = assertVariables(
      await request(
        `builds/triggers/${trigger.trigger_uuid}/environment_variables`,
      ),
    );
    if (activated !== configActivated) refuse("unexpected_build_variables");
    return { tag, triggerId: trigger.trigger_uuid, activated };
  }
  async function readBuild(id) {
    uuid(id);
    const tag = await worker();
    const result = buildEvidence(await request(`builds/builds/${id}`), tag);
    await audit({ operation: "build", buildId: id, outcome: "read" });
    return result;
  }
  /** Arm (on) or disarm (off) activation for the reviewed SHA. Dry-run unless execute; one write, never retried. */
  async function setActivation(sha, { on, execute = false }) {
    if (!SHA.test(sha ?? "")) refuse("full_reviewed_sha_required");
    if (sha !== APPROVED_BUILD_SHA) refuse("sha_not_in_reviewed_allowlist");
    const { triggerId, activated } = await preflight();
    const operation = on ? "activate" : "deactivate";
    if (activated === on) {
      await audit({ operation, sha, outcome: "already" });
      return { operation, sha, changed: false, activated };
    }
    if (!execute) {
      await audit({
        operation: `${operation}_dry_run`,
        sha,
        outcome: "no_write",
      });
      return { dryRun: true, operation, sha };
    }
    await audit({ operation: `${operation}_intent`, sha, outcome: "writing" });
    const route = `builds/triggers/${triggerId}/environment_variables`;
    if (on)
      await request(
        route,
        { [ACTIVATION]: { value: sha, is_secret: false } },
        false,
        "PATCH",
      );
    else await request(`${route}/${ACTIVATION}`, undefined, false, "DELETE");
    const after = await preflight();
    if (after.activated !== on)
      refuse("activation_state_mismatch_do_not_retry");
    await audit({ operation, sha, outcome: "written" });
    return { operation, sha, changed: true, activated: after.activated };
  }
  return {
    setActivation,
    async inspect() {
      const result = await preflight();
      await audit({ operation: "inspect", outcome: "verified" });
      return result;
    },
    readBuild,
    async logs(id) {
      const build = await readBuild(id);
      const evidence = diagnosticLines(
        await request(`builds/builds/${uuid(id)}/logs`),
      );
      await audit({ operation: "logs", buildId: id, outcome: "read" });
      return { build, evidence };
    },
    async trigger(sha, { execute = false } = {}) {
      if (!SHA.test(sha ?? "")) refuse("full_reviewed_sha_required");
      if (sha !== APPROVED_BUILD_SHA) refuse("sha_not_in_reviewed_allowlist");
      const { tag, triggerId, activated } = await preflight();
      const inventory = await request(
        `builds/workers/${tag}/builds?page=1&per_page=100`,
        undefined,
        true,
      );
      const { items: builds, info } = inventory;
      if (
        !Array.isArray(builds) ||
        !object(info) ||
        info.page !== 1 ||
        info.total_pages !== 1 ||
        info.next_page !== false ||
        info.count !== builds.length ||
        info.total_count !== builds.length ||
        !Number.isSafeInteger(info.per_page) ||
        info.per_page < builds.length ||
        info.per_page > 100 ||
        builds.some((b) => b?.status !== "stopped")
      )
        refuse("build_active_or_unknown");
      const body = { branch: BRANCH, commit_hash: sha };
      if (!execute) {
        await audit({ operation: "trigger_dry_run", sha, outcome: "no_write" });
        return { dryRun: true, sha, branch: BRANCH };
      }
      // Durable reservation must happen before POST; ambiguous writes are never automatically retried.
      // One reservation per SHA and phase: a build-only run and one activation run, never a replay of either.
      await reserve(sha, activated ? "activate" : "build");
      await audit({ operation: "trigger_intent", sha, outcome: "reserved" });
      const build = buildEvidence(
        await request(`builds/triggers/${triggerId}/builds`, body),
        tag,
      );
      await audit({
        operation: "trigger_receipt",
        sha,
        buildId: build.buildId,
        outcome: "received",
      });
      if (build.commitSha !== sha || !["api", "manual"].includes(build.source))
        refuse("trigger_result_mismatch_do_not_retry");
      await audit({
        operation: "trigger",
        sha,
        buildId: build.buildId,
        outcome: "created",
      });
      return build;
    },
  };
}
