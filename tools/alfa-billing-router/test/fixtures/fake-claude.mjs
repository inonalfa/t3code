// Stands in for `claude auth status`. Reads the same environment the real one would, prints the
// same shape, and never prints a key. A config dir containing login.json counts as signed in with
// a subscription (that shape is assumed, not captured).
import * as fs from "node:fs";
import * as path from "node:path";

if (process.argv.slice(2).join(" ") !== "auth status") process.exit(2);
const dir = process.env.CLAUDE_CONFIG_DIR ?? "";
const keyed = (process.env.ANTHROPIC_API_KEY ?? "") !== "";
const login = fs.existsSync(path.join(dir, "login.json"));
const out = keyed
  ? {
      loggedIn: true,
      authMethod: "api_key",
      apiProvider: "firstParty",
      apiKeySource: "ANTHROPIC_API_KEY",
    }
  : login
    ? {
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
      }
    : { loggedIn: false, authMethod: "none", apiProvider: "firstParty" };
console.log(JSON.stringify(out));
process.exitCode = out.loggedIn ? 0 : 1;
