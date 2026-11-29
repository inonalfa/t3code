import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

export const print = (message: string) => Effect.runSync(Console.log(message));
export const printError = (message: string) => Effect.runSync(Console.error(message));
