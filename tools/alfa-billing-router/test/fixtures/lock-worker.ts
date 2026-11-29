import { FileStore } from "../../src/store.ts";

// Increments a shared counter inside transact; lost updates would show as a short total.
const [dir, count] = process.argv.slice(2);
const store = new FileStore(dir!);
for (let i = 0; i < Number(count); i++) {
  await store.transact((s) => {
    s.requests.counter = String(Number(s.requests.counter ?? "0") + 1);
  });
}
