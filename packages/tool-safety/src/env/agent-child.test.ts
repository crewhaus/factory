import { describe, expect, test } from "bun:test";
import { agentChildEnv } from "./agent-child";

describe("agentChildEnv", () => {
  test("names the tool and an empty remote Home over whatever the environment held", () => {
    const env = agentChildEnv(
      { PATH: "/bin", CREWHAUS_AGENT_TOOL: "planted", CREWHAUS_SERVER: "https://home.example" },
      "Lint",
    );
    expect(env).toEqual({ PATH: "/bin", CREWHAUS_AGENT_TOOL: "Lint", CREWHAUS_SERVER: "" });
  });

  test("covers every spelling of the two names, and the plain one is always there", () => {
    const env = agentChildEnv(
      { Crewhaus_Server: "https://home.example", crewhaus_agent_tool: "" },
      "RunBuild",
    );
    expect(env).toEqual({
      Crewhaus_Server: "",
      crewhaus_agent_tool: "RunBuild",
      CREWHAUS_AGENT_TOOL: "RunBuild",
      CREWHAUS_SERVER: "",
    });
  });

  test("adds both names to an empty environment", () => {
    expect(agentChildEnv({}, "Bash")).toEqual({ CREWHAUS_AGENT_TOOL: "Bash", CREWHAUS_SERVER: "" });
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
