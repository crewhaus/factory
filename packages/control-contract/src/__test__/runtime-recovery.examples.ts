/** One minimal valid value per schema of the runtime area's recovery half. */
const HOST = {
  platform: "linux",
  sleeps: false,
  suspendEnabled: false,
  lingering: true,
  resumeGaps: 0,
  checkedAt: "2026-11-26T00:00:00.000Z",
} as const;

export const EXAMPLES = {
  harnessAvailability: {
    present: true,
    note: "Keeps running when you close Home.",
    verb: "crewhaus daemon status",
    statements: [
      {
        id: "runs-continuously",
        text: "Keeps running when you close Home.",
        verb: null,
        tone: "ok",
      },
    ],
    host: HOST,
  },
  hostRead: {
    present: true,
    note: "Checked just now.",
    verb: "crewhaus hangar status",
    host: HOST,
  },
} as const;
