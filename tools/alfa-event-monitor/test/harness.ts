import { makeMcpClient } from "../src/client.ts";
import { makeLogger, makeRedactor } from "../src/log.ts";
import { createMonitor, type MonitorConfig } from "../src/monitor.ts";
import { makeMemoryAdapter } from "../src/notify.ts";
import { makeMemoryStore, type StateStore } from "../src/store.ts";
import { FakeT3, TOKEN, URL_ } from "./fake-server.ts";

export const PROJECT = "proj-alfa";
export const PERSONAL = "proj-personal";

export const baseConfig: MonitorConfig = {
  environmentId: "env-test",
  projectIds: [PROJECT],
  excludeThreadIds: [],
  reconcileIntervalMs: 300_000,
  minPollMs: 5_000,
  maxPollMs: 120_000,
  degradedAfterFailures: 3,
  backoff: { baseMs: 1_000, maxMs: 60_000 },
};

export const at = (clock: string) => `2026-11-29T${clock}.000Z`;

export const setup = (overrides: Partial<MonitorConfig> = {}, store?: StateStore) => {
  const fake = new FakeT3();
  const clock = { ms: Date.parse(at("10:00:00")) };
  const memory = store ?? makeMemoryStore(baseConfig.environmentId);
  const adapter = makeMemoryAdapter();
  const logs: Array<string> = [];
  const log = makeLogger(
    (line) => logs.push(line),
    makeRedactor([TOKEN]),
    () => new Date(clock.ms),
  );
  const client = makeMcpClient({
    url: URL_,
    getToken: () => TOKEN,
    // Looked up per call so a test can swap the fake's transport mid-run.
    fetch: (input, init) => fake.fetch(input, init),
    timeoutMs: 1_000,
  });
  const build = () =>
    createMonitor({
      config: { ...baseConfig, ...overrides },
      client,
      store: memory,
      adapter,
      log,
      now: () => new Date(clock.ms),
      random: () => 0.5,
    });
  return {
    fake,
    clock,
    store: memory,
    adapter,
    logs,
    client,
    monitor: build(),
    rebuild: build,
    advance: (ms: number) => {
      clock.ms += ms;
    },
    kinds: () => adapter.delivered.map((n) => n.kind),
  };
};
