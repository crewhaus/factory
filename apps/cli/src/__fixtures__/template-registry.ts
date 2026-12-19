/**
 * A folder registry as a person could be pointed at one: one template a trusted publisher
 * signed, and four nobody should be offered. Its keys are made fresh each time.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type SignableManifest,
  generateSigningKeypair,
  signManifest,
} from "@crewhaus/template-registry";

/** The one template {@link templateRegistry} holds that the catalog offers. */
export const SIGNED_TEMPLATE = {
  name: "greeter",
  version: "1.2.0",
  description: "Says hello",
} as const;

export function templateRegistry(base: string) {
  const trusted = generateSigningKeypair();
  const other = generateSigningKeypair();
  const dir = join(base, "template-registry");
  mkdirSync(dir, { recursive: true });
  const put = (
    file: string,
    change: Partial<SignableManifest>,
    keys?: { readonly publicKey: string; readonly privateKey: string },
  ) => {
    const body: SignableManifest = {
      ...SIGNED_TEMPLATE,
      author: "acme",
      target: "cli",
      yaml: "name: greeter\ntarget: cli\n",
      ...(keys !== undefined ? { publicKey: keys.publicKey } : {}),
      ...change,
    };
    const signature = keys !== undefined ? signManifest(body, keys.privateKey) : undefined;
    writeFileSync(join(dir, `${file}.json`), JSON.stringify({ ...body, signature }));
  };
  put("greeter", {}, trusted);
  put("unsigned", { name: "unsigned" });
  put("elsewhere", { name: "elsewhere" }, other);
  put("graders", { name: "graders", kind: "grader-template" }, trusted);
  // Signed, and answered for a name it was not signed under.
  put("renamed", { name: "greeter-two" }, trusted);
  const pem = join(base, "publisher.pem");
  writeFileSync(pem, trusted.publicKey);
  return {
    dir,
    pem,
    /** What names the registry and the publisher. */
    env: { CREWHAUS_TEMPLATE_REGISTRY: dir, CREWHAUS_PLUGIN_TRUST_ANCHORS: pem },
  };
}
