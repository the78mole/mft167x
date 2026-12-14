import { describe, expect, it } from "vitest";

import {
  MAX_NODES,
  buildProject,
  encodeProject,
  normalizeLayout,
  projectCodeOf,
  readContainer,
  type ProjectLayout,
  type QueegProject,
} from "../src/index.js";
import { fixtureJson } from "./helpers.js";

// The fixture was built by the Python package for 2026-12-14 04:00 tester time.
const NOW = new Date(2026, 11, 14, 4, 0, 0);

describe("buildProject", () => {
  it("builds the same skeleton as the Python package (snake_case layout)", () => {
    const layout = fixtureJson<ProjectLayout>("project-layout.json");
    expect(buildProject(layout, { now: NOW })).toEqual(fixtureJson("project-skeleton.json"));
  });

  it("accepts camelCase layouts", () => {
    const layout: ProjectLayout = {
      code: "K4711",
      name: "Küche Müller",
      client: { name: "Smith", street: "Main Street 1", postalCode: "10115", city: "Berlin" },
      site: { name: "Workshop" },
      boards: [
        {
          code: "V1",
          name: "Main board",
          circuits: [
            { code: "C1", name: "Sockets", testPoints: [{ code: "M1", name: "Socket left" }] },
            { code: "C2", name: "Wallbox", description: "EV charger" },
          ],
        },
      ],
    };
    expect(buildProject(layout, { now: NOW })).toEqual(fixtureJson("project-skeleton.json"));
  });

  it("fills defaults", () => {
    const project = buildProject({ code: " P1 " }).data.projects[0]!;
    expect(project.projectCode).toBe("P1");
    expect(project.projectName).toBe("P1");
    expect(project.region).toBe("Germany");
    expect(project.inspectionTemplateReference).toBe("IEC 60364-6");
    expect(project.client.name).toBe("Default");
    expect(project.client.code).toBe("Default");
    expect(project.distributionBoards).toEqual([]);
  });

  it("validates codes and limits", () => {
    expect(() => buildProject({ code: "" })).toThrow(/needs a code/);
    expect(() => buildProject({ code: "P", boards: [{ code: "V1" }, { code: "V1" }] })).toThrow(/Duplicate/);
    expect(() => buildProject({ code: "P", boards: [{ code: "" }] })).toThrow(/needs a code/);
    expect(() =>
      buildProject({
        code: "P",
        boards: [{ code: "V", circuits: [{ code: "C", testPoints: [{ code: "M" }, { code: "M" }] }] }],
      }),
    ).toThrow(/Duplicate test point/);
    const circuits = Array.from({ length: MAX_NODES }, (_, i) => ({ code: `C${i}` }));
    expect(() => buildProject({ code: "P", boards: [{ code: "V", circuits }] })).toThrow(/Too many/);
  });

  it("converts snake_case keys", () => {
    expect(normalizeLayout({ order_no: "1", boards: [{ supplied_from: "x" }] })).toEqual({
      orderNo: "1",
      boards: [{ suppliedFrom: "x" }],
    });
  });
});

describe("encodeProject", () => {
  it("encodes with the tester schema and deflate", () => {
    const project = fixtureJson<QueegProject>("project-skeleton.json");
    const container = readContainer(encodeProject(project));
    expect(container.codec).toBe("deflate");
    expect(container.records).toEqual([project]);
  });

  it("rejects records that do not fit the schema", () => {
    expect(() =>
      encodeProject({ data: { version: "1", projects: [{}] } } as unknown as QueegProject),
    ).toThrow(/does not match the tester's project schema: \$\.data\.projects\[0\]\.projectCode/);
  });

  it("finds the project code", () => {
    expect(projectCodeOf(fixtureJson<QueegProject>("project-skeleton.json"))).toBe("K4711");
    expect(() => projectCodeOf({} as QueegProject)).toThrow(/Not a project record/);
  });
});
