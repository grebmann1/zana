// Header-comment tests for serializeYaml in yaml-format.ts.
//
// serializeYaml attaches an explanatory HEADER block via doc.commentBefore so a
// human opening the .yml file sees that (a) the file is hand-editable and (b)
// the status fields (lastRunAt/nextRunAt/lastRunResult/runCount) are daemon-
// managed and may be overwritten. No existing test file asserts this — the
// other yaml-format suites only check field ordering, precedence, and the
// every<->ms helpers. A regression dropping commentBefore (or breaking the
// "# "-prefixed rendering) would silently strip that guidance from every
// schedule file, so pin the behavior here.
//
// Pure function, no timers / network / globals → fully deterministic.
import { describe, it, expect } from "vitest";
import {
  serializeYaml,
  parseYaml,
} from "@zana-ai/work/src/scheduling/yaml-format.ts";

describe("serializeYaml — explanatory header comment", () => {
  const sched = {
    id: "hdr-test",
    name: "Header test",
    schedule: { every: "5m", intervalMs: 300_000 },
    action: { type: "spawn-agent", profileId: "researcher", prompt: "run" },
  };

  it("emits the header as YAML comment lines before any data key", () => {
    const yaml = serializeYaml(sched);

    // Every header line is rendered as a "# "-prefixed comment.
    expect(yaml).toMatch(/^#\s+Zana scheduled task/m);
    expect(yaml).toMatch(/#\s+Status fields \(lastRunAt, nextRunAt, lastRunResult, runCount\) are managed/);
    expect(yaml).toMatch(/#\s+by the daemon and may be overwritten on each run\./);

    // The header must precede the first data key so it reads as a file preamble.
    const firstComment = yaml.indexOf("#");
    const firstKey = yaml.indexOf("\nid:") === -1 ? yaml.indexOf("id:") : yaml.indexOf("\nid:");
    expect(firstComment).toBeGreaterThanOrEqual(0);
    expect(firstComment).toBeLessThan(firstKey);
  });

  it("keeps the header purely as a comment — it does not pollute the parsed data", () => {
    // YAML.parse drops comments, so a serialize->parse round-trip must yield a
    // clean object with no header text leaking into keys/values.
    const parsed = parseYaml(serializeYaml(sched));

    expect(parsed.id).toBe("hdr-test");
    expect(parsed.name).toBe("Header test");
    // No stray key sourced from the header prose.
    expect(Object.keys(parsed)).not.toContain("Zana scheduled task");
    expect(JSON.stringify(parsed)).not.toContain("managed");
  });
});
