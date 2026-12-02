import assert from "node:assert/strict";
import test from "node:test";
import {
  createCloudflareBuilds,
  diagnosticLines,
  APPROVED_BUILD_SHA,
} from "../src/cloudflare/client.mjs";
const tag = "652c54b8bc7b464b9b72da1098001e1d";
const id = "667c79b5-e121-46d7-89a4-f0a79625dff2";
const sha = APPROVED_BUILD_SHA;
const vars = Object.fromEntries(
  Object.entries({
    ALFA_PROD_CLOUD_BUILD: "alfa-ai-site",
    NODE_VERSION: "22",
    NODE_OPTIONS: "--max-old-space-size=4096",
    NEXT_TELEMETRY_DISABLED: "1",
  }).map(([k, value]) => [k, { value, is_secret: false }]),
);
const trigger = {
  trigger_uuid: id,
  external_script_id: tag,
  branch_includes: ["release/prod"],
  branch_excludes: [],
  root_directory: "/",
  build_command: "node ops/production/build.mjs",
  deploy_command: "node ops/production/deploy.mjs",
  repo_connection: {
    provider_type: "github",
    provider_account_name: "inonalfa",
    repo_name: "alfa-ai-website",
  },
};
const build = {
  build_uuid: id,
  status: "queued",
  trigger,
  build_trigger_metadata: {
    branch: "release/prod",
    commit_hash: sha,
    build_trigger_source: "api",
    provider_type: "github",
    provider_account_name: "inonalfa",
    repo_name: "alfa-ai-website",
  },
};
function harness(
  change: (route: string, result: unknown) => unknown = (_r, v) => v,
  postFailure = false,
  pages = 1,
) {
  const calls: { route: string; method: string; body?: unknown }[] = [];
  const audits: unknown[] = [];
  const reservations = new Set();
  const api = createCloudflareBuilds({
    token: "synthetic_token_0123456789",
    sleep: async () => {},
    audit: async (e) => {
      audits.push(e);
    },
    reserve: async (key) => {
      if (reservations.has(key)) throw new Error("reserved");
      reservations.add(key);
    },
    fetchImpl: async (url, init) => {
      assert.ok(
        url.startsWith(
          "https://api.cloudflare.com/client/v4/accounts/c48a00b3a5d2f7c5f5511edf9879d411/",
        ),
      );
      assert.equal(init.redirect, "error");
      const route = url
        .split("c48a00b3a5d2f7c5f5511edf9879d411/")[1]
        .split("?")[0];
      calls.push({
        route,
        method: init.method,
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      if (init.method === "POST" && postFailure)
        throw new Error("Authorization: sensitive fake response");
      let result: unknown;
      if (route === "workers/scripts") result = [{ id: "alfa-ai-site", tag }];
      else if (route === `builds/workers/${tag}`)
        result = {
          script_tag: tag,
          previews_enabled: false,
          git_repository: {
            ...trigger.repo_connection,
            branch: "release/prod",
          },
          production_settings: { ...trigger, environment_variables: vars },
        };
      else if (route.endsWith("/subdomain"))
        result = { enabled: false, previews_enabled: false };
      else if (route === "workers/domains") result = [];
      else if (route.endsWith("/triggers")) result = [trigger];
      else if (route.endsWith("/environment_variables")) result = vars;
      else if (route.endsWith("/logs"))
        result = {
          lines: [
            [1, "token=must-not-leak"],
            [2, "WORKERS_CI_COMMIT_SHA must equal the checked-out 40-hex HEAD"],
          ],
        };
      else if (route === `builds/workers/${tag}/builds`) result = [];
      else result = build;
      const changed = change(route, result);
      const count = Array.isArray(changed) ? changed.length : 0;
      return new Response(
        JSON.stringify({
          success: true,
          result: changed,
          result_info: {
            page: 1,
            per_page: 100,
            count,
            total_count: count,
            total_pages: pages,
            next_page: pages > 1,
          },
        }),
      );
    },
  });
  return { api, calls, audits };
}
test("default trigger is read-only; executed request pins full SHA and branch without overriding metadata/settings", async () => {
  const h = harness();
  assert.equal((await h.api.trigger(sha)).dryRun, true);
  assert.ok(h.calls.every((c) => c.method === "GET"));
  assert.equal((await h.api.trigger(sha, { execute: true })).commitSha, sha);
  const posts = h.calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].route, `builds/triggers/${id}/builds`);
  assert.deepEqual(posts[0].body, { branch: "release/prod", commit_hash: sha });
  await assert.rejects(h.api.trigger(sha, { execute: true }), /reserved/);
  assert.equal(h.calls.filter((c) => c.method === "POST").length, 1);
  assert.doesNotMatch(JSON.stringify(h.audits), /synthetic_token/);
});
test("unexpected Worker/repo/commands/routes/variables/preview/trigger all refuse before POST", async () => {
  const mutations: ((r: string, v: any) => any)[] = [
    (r, v) => (r === "workers/scripts" ? [] : v),
    (r, v) =>
      r.endsWith("/triggers") ? [{ ...trigger, branch_includes: ["*"] }] : v,
    (r, v) =>
      r.endsWith("/triggers")
        ? [{ ...trigger, deploy_command: "npx wrangler deploy" }]
        : v,
    (r, v) =>
      r.endsWith("/triggers")
        ? [
            {
              ...trigger,
              repo_connection: {
                ...trigger.repo_connection,
                repo_name: "other",
              },
            },
          ]
        : v,
    (r, v) => (r.endsWith("/triggers") ? [trigger, trigger] : v),
    (r, v) =>
      r.endsWith("/environment_variables")
        ? { ...vars, ALFA_PROD_DEPLOY: { value: sha, is_secret: false } }
        : v,
    (r, v) =>
      r.endsWith("/subdomain") ? { enabled: true, previews_enabled: false } : v,
    (r, v) => (r === "workers/domains" ? [{ service: "alfa-ai-site" }] : v),
    (r, v) =>
      r === `builds/workers/${tag}` ? { ...v, previews_enabled: true } : v,
  ];
  for (const mutate of mutations) {
    const h = harness(mutate);
    await assert.rejects(h.api.trigger(sha, { execute: true }));
    assert.ok(h.calls.every((c) => c.method === "GET"));
  }
});
test("ambiguous POST is never replayed, raw transport errors and arbitrary logs never escape", async () => {
  const h = harness(undefined, true);
  await assert.rejects(
    h.api.trigger(sha, { execute: true }),
    /^Error: trigger_ambiguous_do_not_retry$/,
  );
  await assert.rejects(h.api.trigger(sha, { execute: true }), /reserved/);
  assert.equal(h.calls.filter((c) => c.method === "POST").length, 1);
  assert.deepEqual(
    diagnosticLines({
      lines: [
        [1, "token=secret"],
        [2, "HEAD is now at abcdef123"],
      ],
    }),
    [{ checkout: "abcdef123" }],
  );
});
test("build/log reads enforce membership and expose actual empty hook metadata without substituting a SHA", async () => {
  const h = harness((r, v) =>
    r === `builds/builds/${id}`
      ? {
          ...build,
          build_trigger_metadata: {
            ...build.build_trigger_metadata,
            commit_hash: "",
            build_trigger_source: "deploy_hook",
          },
        }
      : v,
  );
  assert.equal((await h.api.logs(id)).build.commitSha, "");
  assert.deepEqual((await h.api.logs(id)).evidence, [
    { refused: "sha_mismatch" },
  ]);
  const foreign = harness((r, v) =>
    r === `builds/builds/${id}`
      ? { ...build, trigger: { ...trigger, external_script_id: "foreign" } }
      : v,
  );
  await assert.rejects(foreign.api.logs(id), /foreign_build/);
  assert.ok(!foreign.calls.some((c) => c.route.endsWith("/logs")));
  await assert.rejects(h.api.readBuild("../secret"), /invalid_uuid/);
  await assert.rejects(
    h.api.trigger("short", { execute: true }),
    /full_reviewed_sha_required/,
  );
  await assert.rejects(
    h.api.trigger("a".repeat(40), { execute: true }),
    /sha_not_in_reviewed_allowlist/,
  );
});
test("HTTP read retries are bounded and do not retry authorization failures", async () => {
  for (const [status, expected] of [
    [503, 3],
    [403, 1],
  ]) {
    let calls = 0;
    const api = createCloudflareBuilds({
      token: "synthetic_token_0123456789",
      sleep: async () => {},
      audit: async () => {},
      reserve: async () => {},
      fetchImpl: async () => {
        calls++;
        return new Response("not echoed", { status });
      },
    });
    await assert.rejects(
      api.inspect(),
      new RegExp(`cloudflare_http_${status}`),
    );
    assert.equal(calls, expected);
  }
});
test("an already running provider build prevents a duplicate cloud job", async () => {
  const h = harness((r, v) =>
    r === `builds/workers/${tag}/builds` ? [{ status: "running" }] : v,
  );
  await assert.rejects(
    h.api.trigger(sha, { execute: true }),
    /build_active_or_unknown/,
  );
  assert.ok(h.calls.every((c) => c.method === "GET"));
});
test("missing and unknown provider states fail closed before POST", async () => {
  for (const status of [undefined, "unknown"]) {
    const h = harness((r, v) =>
      r === `builds/workers/${tag}/builds` ? [{ status }] : v,
    );
    await assert.rejects(
      h.api.trigger(sha, { execute: true }),
      /build_active_or_unknown/,
    );
    assert.ok(h.calls.every((c) => c.method === "GET"));
  }
});
test("incomplete paginated provider inventory cannot authorize another build", async () => {
  const h = harness(undefined, false, 2);
  await assert.rejects(
    h.api.trigger(sha, { execute: true }),
    /build_active_or_unknown/,
  );
  assert.ok(h.calls.every((c) => c.method === "GET"));
});
test("provider API manual label retains exact SHA checks and persists receipt without replay", async () => {
  const h = harness((r, v) =>
    r === `builds/triggers/${id}/builds`
      ? {
          ...build,
          build_trigger_metadata: {
            ...build.build_trigger_metadata,
            build_trigger_source: "manual",
          },
        }
      : v,
  );
  assert.equal((await h.api.trigger(sha, { execute: true })).source, "manual");
  assert.ok(
    h.audits.some(
      (a: { operation?: string }) => a.operation === "trigger_receipt",
    ),
  );
  const wrong = harness((r, v) =>
    r === `builds/triggers/${id}/builds`
      ? {
          ...build,
          build_trigger_metadata: {
            ...build.build_trigger_metadata,
            commit_hash: "b".repeat(40),
            build_trigger_source: "manual",
          },
        }
      : v,
  );
  await assert.rejects(
    wrong.api.trigger(sha, { execute: true }),
    /trigger_result_mismatch_do_not_retry/,
  );
  assert.equal(wrong.calls.filter((c) => c.method === "POST").length, 1);
  assert.ok(
    wrong.audits.some(
      (a: { operation?: string }) => a.operation === "trigger_receipt",
    ),
  );
});
const pinned = { ...vars, ALFA_PROD_DEPLOY: { value: sha, is_secret: false } };
const withVars = (current: () => unknown) => (r: string, v: unknown) => {
  if (r.endsWith("/environment_variables")) return current();
  if (r === `builds/workers/${tag}`)
    return {
      ...(v as object),
      production_settings: { ...trigger, environment_variables: current() },
    };
  return v;
};
test("activation pin: only the reviewed SHA is accepted, on both trigger and config, and arms a separate reservation", async () => {
  for (const bad of [
    { ...vars, ALFA_PROD_DEPLOY: { value: "b".repeat(40), is_secret: false } },
    { ...vars, ALFA_PROD_DEPLOY: { value: sha, is_secret: true } },
    { ...pinned, EXTRA: { value: "1", is_secret: false } },
  ]) {
    const h = harness(withVars(() => bad));
    await assert.rejects(h.api.trigger(sha, { execute: true }));
    assert.ok(h.calls.every((c) => c.method === "GET"));
  }
  const h = harness(withVars(() => pinned));
  await h.api.trigger(sha, { execute: true });
  assert.equal(h.calls.filter((c) => c.method === "POST").length, 1);
});
test("activate/deactivate: dry-run writes nothing; execute writes once with the exact pin and verifies read-back", async () => {
  let current: unknown = vars;
  const dry = harness(withVars(() => current));
  assert.equal((await dry.api.setActivation(sha, { on: true })).dryRun, true);
  assert.ok(dry.calls.every((c) => c.method === "GET"));
  const h = harness((r, v) => {
    const last = h.calls.at(-1);
    if (last?.method === "PATCH") current = pinned;
    if (last?.method === "DELETE") current = vars;
    return withVars(() => current)(r, v);
  });
  const on = await h.api.setActivation(sha, { on: true, execute: true });
  assert.deepEqual([on.changed, on.activated], [true, true]);
  const patch = h.calls.filter((c) => c.method === "PATCH");
  assert.equal(patch.length, 1);
  assert.match(
    patch[0].route,
    /^builds\/triggers\/[a-f0-9-]+\/environment_variables$/,
  );
  assert.deepEqual(patch[0].body, {
    ALFA_PROD_DEPLOY: { value: sha, is_secret: false },
  });
  const again = await h.api.setActivation(sha, { on: true, execute: true });
  assert.equal(again.changed, false);
  const off = await h.api.setActivation(sha, { on: false, execute: true });
  assert.deepEqual([off.changed, off.activated], [true, false]);
  const del = h.calls.filter((c) => c.method === "DELETE");
  assert.equal(del.length, 1);
  assert.match(del[0].route, /\/environment_variables\/ALFA_PROD_DEPLOY$/);
  await assert.rejects(
    h.api.setActivation("b".repeat(40), { on: true, execute: true }),
    /sha_not_in_reviewed_allowlist/,
  );
});
test("activation write whose read-back disagrees refuses and is not retried", async () => {
  const h = harness(withVars(() => vars));
  await assert.rejects(
    h.api.setActivation(sha, { on: true, execute: true }),
    /activation_state_mismatch_do_not_retry/,
  );
  assert.equal(h.calls.filter((c) => c.method === "PATCH").length, 1);
});
test("after cutover only the apex may name the Worker; any other hostname refuses", async () => {
  const ok = harness((r, v) =>
    r === "workers/domains"
      ? [{ service: "alfa-ai-site", hostname: "alfa-ai.co.il" }]
      : v,
  );
  assert.equal((await ok.api.trigger(sha)).dryRun, true);
  const bad = harness((r, v) =>
    r === "workers/domains"
      ? [{ service: "alfa-ai-site", hostname: "www.alfa-ai.co.il" }]
      : v,
  );
  await assert.rejects(bad.api.trigger(sha), /worker_has_domain/);
});
