/**
 * An app's key and secrets, by derived name in Home's secret store: `github-app.<con>.pem`,
 * `.webhook` and `.client`, where `<con>` is the app's connection id. GitHub's own number for
 * an app is unique only on its server, so it names nothing here. No record names the secrets;
 * a view says only whether each is there.
 */
import { isId } from "@crewhaus/control-contract";
import type { Secrets } from "@crewhaus/secrets-manager";

export type AppSecretKind = "pem" | "webhook" | "client";

/** The secret store's name for one of the secrets of the app whose connection is `con`. */
export function appSecretName(con: string, kind: AppSecretKind): string {
  if (!isId("con", con)) throw new Error("An app's secrets are named by its connection, con_….");
  return `github-app.${con}.${kind}`;
}

/** One of an app's secrets, or `undefined` when the store does not hold it. */
export async function readAppSecret(
  secrets: Secrets,
  con: string,
  kind: AppSecretKind,
): Promise<string | undefined> {
  try {
    const value = await secrets.get(appSecretName(con, kind));
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Store an app's key and secrets. The client secret is kept with its id: `<id>\n<secret>`. */
export async function storeAppSecrets(
  secrets: Secrets,
  con: string,
  values: {
    readonly pem: string;
    readonly webhook: string | null;
    readonly clientId: string;
    readonly clientSecret: string;
  },
): Promise<void> {
  await secrets.rotate(appSecretName(con, "pem"), { newValue: values.pem });
  if (values.webhook !== null) {
    await secrets.rotate(appSecretName(con, "webhook"), { newValue: values.webhook });
  }
  await secrets.rotate(appSecretName(con, "client"), {
    newValue: `${values.clientId}\n${values.clientSecret}`,
  });
}

/** The app's client id and secret, from the store. */
export async function readClient(
  secrets: Secrets,
  con: string,
): Promise<{ readonly clientId: string; readonly clientSecret: string } | undefined> {
  const raw = await readAppSecret(secrets, con, "client");
  if (raw === undefined) return undefined;
  const cut = raw.indexOf("\n");
  if (cut <= 0) return undefined;
  return { clientId: raw.slice(0, cut), clientSecret: raw.slice(cut + 1) };
}

/** Which of an app's secrets the store holds. Values are never read into a view. */
export async function configuredOf(
  secrets: Secrets,
  con: string,
): Promise<{ readonly pem: boolean; readonly webhook: boolean; readonly client: boolean }> {
  const has = async (kind: AppSecretKind) =>
    (await readAppSecret(secrets, con, kind)) !== undefined;
  return { pem: await has("pem"), webhook: await has("webhook"), client: await has("client") };
}

/** Delete an app's three secrets; answers the ones the store would not delete. */
export async function deleteAppSecrets(
  secrets: Secrets,
  con: string,
): Promise<readonly AppSecretKind[]> {
  const left: AppSecretKind[] = [];
  for (const kind of ["pem", "webhook", "client"] as const) {
    try {
      await secrets.delete(appSecretName(con, kind));
    } catch {
      left.push(kind);
    }
  }
  return left;
}
