import { describe, expect, test } from "bun:test";
import { agentChildEnv } from "./agent-child";

describe("agentChildEnv", () => {
  test("names the tool, an empty remote Home and no lease over whatever the environment held", () => {
    const env = agentChildEnv(
      {
        PATH: "/bin",
        CREWHAUS_AGENT_TOOL: "planted",
        CREWHAUS_SERVER: "https://home.example",
        CREWHAUS_LEASE_REF: "the-lease",
      },
      "Lint",
    );
    expect(env).toEqual({
      PATH: "/bin",
      CREWHAUS_AGENT_TOOL: "Lint",
      CREWHAUS_SERVER: "",
      CREWHAUS_LEASE_REF: "",
    });
  });

  test("covers every spelling of the names, and the plain one is always there", () => {
    const env = agentChildEnv(
      {
        Crewhaus_Server: "https://home.example",
        crewhaus_agent_tool: "",
        Crewhaus_Lease_Ref: "the-lease",
      },
      "RunBuild",
    );
    expect(env).toEqual({
      Crewhaus_Server: "",
      crewhaus_agent_tool: "RunBuild",
      Crewhaus_Lease_Ref: "",
      CREWHAUS_AGENT_TOOL: "RunBuild",
      CREWHAUS_SERVER: "",
      CREWHAUS_LEASE_REF: "",
    });
  });

  test("adds every name to an empty environment", () => {
    expect(agentChildEnv({}, "Bash")).toEqual({
      CREWHAUS_AGENT_TOOL: "Bash",
      CREWHAUS_SERVER: "",
      CREWHAUS_LEASE_REF: "",
    });
  });

  test("leaves its input and every other key alone", () => {
    const given = {
      CREWHAUS_SERVER: "https://home.example",
      CREWHAUS_SERVERS: "kept",
      CREWHAUS_HANGAR_ROOT: "/home/me/.crewhaus",
      UNSET: undefined,
    };
    const before = { ...given };
    const env = agentChildEnv<string | undefined>(given, "Bash");
    expect(given).toEqual(before);
    expect(env["CREWHAUS_SERVERS"]).toBe("kept");
    expect(env["CREWHAUS_HANGAR_ROOT"]).toBe("/home/me/.crewhaus");
    expect(Object.hasOwn(env, "UNSET")).toBe(true);
    expect(env["UNSET"]).toBeUndefined();
  });
});
