import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { saveCredential } from "../src/credential-store.ts";
import { makeJsonlAdapter } from "../src/notify.ts";
import {
  assertNotInT3Userdata,
  isInsideT3Userdata,
  PrivateFileError,
  writePrivateFile,
} from "../src/private-file.ts";
import { assertSafeStatePath, makeFileStore } from "../src/store.ts";

/**
 * Everything happens in temp trees. A stand-in "home" holds a stand-in `.t3/userdata`, and the guard is
 * told where it is, so no case here depends on, reads, or writes the real install.
 */
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const tree = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-guard-"));
  made.push(root);
  const home = path.join(root, "home");
  const userdata = path.join(home, ".t3", "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  fs.mkdirSync(path.join(root, "safe"), { recursive: true });
  return { root, home, userdata, where: { homedir: home, env: {} } };
};
const win = process.platform === "win32";

describe("any .t3/userdata pair is refused, at any depth", () => {
  it("catches the plain, nested and repeated forms", () => {
    const { root, where } = tree();
    for (const guarded of [
      path.join(root, ".t3", "userdata", "state.json"),
      path.join(root, ".t3", "userdata"),
      path.join(root, "a", "b", ".t3", "userdata", "deep", "x.json"),
      // The first .t3 is not followed by userdata; a later one is.
      path.join(root, ".t3", "scratch", "work", ".t3", "userdata", "state.json"),
      path.join(root, ".t3", ".t3", "userdata", "state.json"),
      path.join(root, ".t3", "userdata", ".t3", "x"),
    ]) {
      assert.equal(isInsideT3Userdata(guarded, where), true, guarded);
    }
  });

  it("does not refuse look-alikes", () => {
    const { root, where } = tree();
    for (const fine of [
      path.join(root, ".t3", "scratch", "state.json"),
      path.join(root, "userdata", "state.json"),
      path.join(root, ".t3x", "userdata", "state.json"),
      path.join(root, "x.t3", "userdata", "state.json"),
      path.join(root, ".t3", "userdata2", "state.json"),
      path.join(root, "safe", "state.json"),
    ]) {
      assert.equal(isInsideT3Userdata(fine, where), false, fine);
    }
  });

  it("ignores case, dot segments and traversal", () => {
    const { root, where } = tree();
    for (const guarded of [
      path.join(root, ".T3", "UserData", "state.json"),
      path.join(root, ".t3", "USERDATA"),
      `${path.join(root, "safe")}${path.sep}..${path.sep}.t3${path.sep}userdata${path.sep}x`,
      `${path.join(root, "safe")}${path.sep}.${path.sep}..${path.sep}.t3${path.sep}.${path.sep}userdata`,
    ]) {
      assert.equal(isInsideT3Userdata(guarded, where), true, guarded);
    }
  });

  it("treats mixed separators as one path", { skip: !win }, () => {
    const { root, where } = tree();
    assert.equal(isInsideT3Userdata(`${root}/.t3\\userdata/x.json`, where), true);
  });
});

describe("Windows name quirks", { skip: !win }, () => {
  it("ignores trailing dots and spaces and the long-path prefixes", () => {
    const { root, where } = tree();
    for (const guarded of [
      `${root}\\.t3.\\userdata\\x`,
      `${root}\\.t3 \\userdata .\\x`,
      `${root}\\.t3\\userdata...\\x`,
      `\\\\?\\${root}\\.t3\\userdata\\x`,
      `\\\\.\\${root}\\.t3\\userdata\\x`,
    ]) {
      assert.equal(isInsideT3Userdata(guarded, where), true, guarded);
    }
  });
});

describe("the real install, reached any other way", () => {
  const link = (target: string, at: string) =>
    fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

  it("refuses a path that reaches the install folder through a symlink or junction", () => {
    const { root, userdata, where } = tree();
    const alias = path.join(root, "alias");
    link(userdata, alias);
    assert.equal(isInsideT3Userdata(path.join(alias, "state.json"), where), true);
    // A file that does not exist yet, below the alias.
    assert.equal(isInsideT3Userdata(path.join(alias, "new", "dir", "x.json"), where), true);
  });

  it("refuses an alias of the whole home, and a chain of aliases", () => {
    const { root, home, where } = tree();
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    link(home, first);
    link(first, second);
    assert.equal(isInsideT3Userdata(path.join(second, ".t3", "userdata", "x"), where), true);
    assert.equal(isInsideT3Userdata(path.join(second, "other", "x"), where), false);
  });

  it("allows an alias that leads somewhere else", () => {
    const { root, where } = tree();
    const alias = path.join(root, "alias-safe");
    link(path.join(root, "safe"), alias);
    assert.equal(isInsideT3Userdata(path.join(alias, "state.json"), where), false);
  });

  it("refuses the folder a custom T3CODE_HOME names, and an alias of it", () => {
    const { root } = tree();
    const custom = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(custom, "userdata"), { recursive: true });
    const where = { homedir: path.join(root, "unrelated-home"), env: { T3CODE_HOME: custom } };
    assert.equal(isInsideT3Userdata(path.join(custom, "userdata", "x.json"), where), true);
    assert.equal(isInsideT3Userdata(path.join(custom, "other", "x.json"), where), false);
    const alias = path.join(root, "custom-alias");
    link(path.join(custom, "userdata"), alias);
    assert.equal(isInsideT3Userdata(path.join(alias, "x.json"), where), true);
  });

  it("refuses the install folder itself, not only what is inside it", () => {
    const { userdata, where } = tree();
    assert.equal(isInsideT3Userdata(userdata, where), true);
  });
});

describe("every writer refuses before it creates anything", () => {
  const guarded = () => {
    const { root } = tree();
    const dir = path.join(root, ".t3", "scratch", "x", ".t3", "userdata", "sub");
    return { root, dir, file: path.join(dir, "state.json") };
  };
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof PrivateFileError ? error.code : String(error);
    }
    return "no_error";
  };

  it("assertNotInT3Userdata throws a coded error", () => {
    const { file } = guarded();
    assert.equal(
      code(() => assertNotInT3Userdata(file)),
      "path_inside_t3_userdata",
    );
  });

  it("the private writer, the credential store and the cursor writer", () => {
    const { root, file } = guarded();
    assert.equal(
      code(() => writePrivateFile(file, "x")),
      "path_inside_t3_userdata",
    );
    assert.equal(
      code(() =>
        saveCredential(file, {
          version: 1,
          issuer: "https://t3.example.invalid",
          resource: "https://t3.example.invalid/mcp",
          scope: "orchestration:read",
          accessToken: "t",
          issuedAt: "2026-11-30T00:00:00.000Z",
          expiresAt: "2026-12-30T00:00:00.000Z",
        }),
      ),
      "path_inside_t3_userdata",
    );
    assert.equal(
      fs.existsSync(path.join(root, ".t3", "scratch", "x")),
      false,
      "nothing was created",
    );
  });

  it("the notification log and the monitor state file", async () => {
    const { root, file } = guarded();
    await assert.rejects(makeJsonlAdapter(file).deliver({} as never), /path_inside_t3_userdata/u);
    assert.throws(
      () => makeFileStore(file, "env", () => undefined),
      /must not live under \.t3\/userdata/u,
    );
    assert.throws(() => assertSafeStatePath(file), /must not live under \.t3\/userdata/u);
    assert.equal(
      fs.existsSync(path.join(root, ".t3", "scratch", "x")),
      false,
      "nothing was created",
    );
  });

  it("still lets a normal private location through", () => {
    const { root } = tree();
    const file = path.join(root, "safe", "private", "state.json");
    writePrivateFile(file, "ok");
    assert.equal(fs.readFileSync(file, "utf8"), "ok");
    assert.doesNotThrow(() => assertSafeStatePath(path.join(root, "safe", "state.json")));
  });
});

describe("Windows 8.3 short names", { skip: process.platform !== "win32" }, () => {
  it("refuses a short-name alias of the install folder, when the volume has short names", (t) => {
    const { root, where } = tree();
    // A name that needs a short form: longer than eight characters, so Windows may assign one.
    const longHome = path.join(root, "a-long-home-folder-name");
    fs.mkdirSync(path.join(longHome, ".t3", "userdata"), { recursive: true });
    let short = longHome;
    try {
      short = (
        spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${longHome}") do @echo %~sI`], {
          encoding: "utf8",
          windowsVerbatimArguments: true,
        }).stdout ?? longHome
      ).trim();
    } catch {
      short = longHome;
    }
    if (short.toLowerCase() === longHome.toLowerCase() || !short.includes("~")) {
      t.skip("this volume does not create 8.3 short names");
      return;
    }
    const viaShort = path.join(short, ".t3", "userdata", "state.json");
    assert.equal(isInsideT3Userdata(viaShort, where), true);
    // The install folder reached only through the short name of a home that is not named in the guard's own list.
    const other = { homedir: short, env: {} };
    assert.equal(isInsideT3Userdata(path.join(longHome, ".t3", "userdata", "x"), other), true);
  });
});
