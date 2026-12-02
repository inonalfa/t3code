import { parseArgs } from "node:util";
import { createCloudflareBuilds } from "./client.mjs";
import { readToken, localControls } from "./credential.mjs";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      id: { type: "string" },
      sha: { type: "string" },
      execute: { type: "boolean", default: false },
    },
  });
  if (
    positionals.length !== 1 ||
    !["inspect", "build", "logs", "trigger", "activate", "deactivate"].includes(
      positionals[0],
    )
  )
    throw new Error("operation_not_allowlisted");
  const operation = positionals[0];
  if (
    (!["trigger", "activate", "deactivate"].includes(operation) &&
      (values.sha !== undefined || values.execute)) ||
    (!["build", "logs"].includes(operation) && values.id !== undefined)
  )
    throw new Error("unexpected_arguments");
  const api = createCloudflareBuilds({
    token: readToken(),
    ...localControls(),
  });
  let result;
  if (operation === "inspect") result = await api.inspect();
  if (operation === "build") result = await api.readBuild(values.id);
  if (operation === "logs") result = await api.logs(values.id);
  if (operation === "trigger")
    result = await api.trigger(values.sha, { execute: values.execute });
  if (operation === "activate" || operation === "deactivate")
    result = await api.setActivation(values.sha, {
      on: operation === "activate",
      execute: values.execute,
    });
  console.log(JSON.stringify(result));
}
main().catch((error) => {
  // API/credential boundary emits only coded errors. Never print arbitrary response bodies/stacks.
  const code =
    error instanceof Error && /^[a-z0-9_]+$/.test(error.message)
      ? error.message
      : "operation_refused";
  console.error(JSON.stringify({ error: code }));
  process.exitCode = 1;
});
