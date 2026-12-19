/**
 * An app's key and secrets, by derived name in Home's secret store: `github-app.<appId>.pem`,
 * `.webhook` and `.client`. No record names them; a view says only whether each is there.
 */
import type { Secrets } from "@crewhaus/secrets-manager";

export type AppSecretKind = "pem" | "webhook" | "client";

/** The secret store's name for one of an app's secrets. */
export function appSecretName(appId: number, kind: AppSecretKind): string {
  if (!Number.isSafeInteger(appId) || appId < 1) throw new Error("An app's id is GitHub's number.");
  return `github-app.${appId}.${kind}`;
}

/** One of an app's secrets, or `undefined` when the store does not hold it. */
export async function readAppSecret(
  secrets: Secrets,
  appId: number,
  kind: AppSecretKind,
): Promise<string | undefined> {
  try {
    const value = await secrets.get(appSecretName(appId, kind));
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Store an app's key and secrets. The client secret is kept with its id: `<id>\n<secret>`. */
export async function storeAppSecrets(
  secrets: Secrets,
  appId: number,
  values: {
    readonly pem: string;
    readonly webhook: string | null;
    readonly clientId: string;
    readonly clientSecret: string;
  },
): Promise<void> {
  await secrets.rotate(appSecretName(appId, "pem"), { newValue: values.pem });
  if (values.webhook !== null) {
    await secrets.rotate(appSecretName(appId, "webhook"), { newValue: values.webhook });
  }
  await secrets.rotate(appSecretName(appId, "client"), {
    newValue: `${values.clientId}\n${values.clientSecret}`,
  });
}

/** The app's client id and secret, from the store. */
export async function readClient(
  secrets: Secrets,
  appId: number,
): Promise<{ readonly clientId: string; readonly clientSecret: string } | undefined> {
  const raw = await readAppSecret(secrets, appId, "client");
  if (raw === undefined) return undefined;
  const cut = raw.indexOf("\n");
  if (cut <= 0) return undefined;
  return { clientId: raw.slice(0, cut), clientSecret: raw.slice(cut + 1) };
}

/** Which of an app's secrets the store holds. Values are never read into a view. */
export async function configuredOf(
  secrets: Secrets,
  appId: number | undefined,
): Promise<{ readonly pem: boolean; readonly webhook: boolean; readonly client: boolean }> {
  if (appId === undefined) return { pem: false, webhook: false, client: false };
  const has = async (kind: AppSecretKind) =>
    (await readAppSecret(secrets, appId, kind)) !== undefined;
  return { pem: await has("pem"), webhook: await has("webhook"), client: await has("client") };
}

/** Delete an app's three secrets; answers the ones the store would not delete. */
export async function deleteAppSecrets(
  secrets: Secrets,
  appId: number,
): Promise<readonly AppSecretKind[]> {
  const left: AppSecretKind[] = [];
  for (const kind of ["pem", "webhook", "client"] as const) {
    try {
      await secrets.delete(appSecretName(appId, kind));
    } catch {
      left.push(kind);
    }
  }
  return left;
}
