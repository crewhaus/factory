/**
 * `@crewhaus/run-context/testing`: for tests that arm a locality fence in their own process.
 */
import { PROXY_VARIABLES } from "./hosts";
import { PROXY_VALUES_KEY } from "./scope";

/**
 * Take the variables a fence reads out of `process.env` and forget the values seen, so a
 * test says the same behind a proxy as without one. Answers what puts the variables back.
 */
export function withoutProxyVariables(): () => void {
  const forget = (): void => {
    const holder = globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>;
    holder[PROXY_VALUES_KEY]?.clear();
  };
  const own = new Map(PROXY_VARIABLES.map((name) => [name, process.env[name]] as const));
  for (const name of PROXY_VARIABLES) Reflect.deleteProperty(process.env, name);
  forget();
  return () => {
    for (const [name, value] of own) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    forget();
  };
}
