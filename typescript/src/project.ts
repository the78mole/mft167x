/**
 * Build and encode projects for writing them to the tester (`QWP`).
 *
 * A project sent to the tester is a skeleton: project, client, site, distribution boards,
 * circuits and test points. All IDs stay empty and no tests are sent; the tester assigns the
 * IDs and adds its standard set of test slots to every board, circuit and test point.
 * See `spec/protocol.md`, section "`QWP <length>` – write a project".
 */

import { writeContainer, type WriteContainerOptions } from "./avro.js";
import { toTesterSeconds } from "./protocol.js";
import { QUEEG_PROJECT_SCHEMA } from "./schema.js";
import type {
  Circuit,
  DistributionBoard,
  ProtectiveDevice,
  Projects,
  QueegProject,
  TestPoint,
  Address,
  LocationTag,
} from "./types.js";

/** The tester (and TruTest) reject projects with more boards plus circuits than this. */
export const MAX_NODES = 3000;

/** Version string TruTest puts into projects it writes; the tester replaces it with its ID line. */
export const WRITE_VERSION = "1.0.0";

export const DEFAULT_REGION = "Germany";
export const DEFAULT_TEMPLATE = "IEC 60364-6";
/** Spelling as used by the tester firmware. */
export const DEFAULT_CERTIFICATE_TYPE = "Intitial verification";
export const DEFAULT_STATUS = "Open";
export const DEFAULT_SYSTEM_TYPE = "TN-C-S";
export const DEFAULT_PHASES = "3-phase 4-wires";
const DEFAULT_PARTY = "Default";

/** Client or site of a {@link ProjectLayout}. */
export interface PartyLayout {
  name?: string;
  code?: string;
  street?: string;
  city?: string;
  postalCode?: string;
  country?: string;
  gps?: string;
  contact?: string;
  email?: string;
  phone?: string;
  fax?: string;
}

/** Test point of a {@link CircuitLayout}. */
export interface TestPointLayout {
  code: string;
  name?: string;
}

/** Circuit of a {@link BoardLayout}. */
export interface CircuitLayout {
  code: string;
  name?: string;
  number?: string;
  description?: string;
  location?: string;
  locationDescription?: string;
  testPoints?: TestPointLayout[];
}

/** Distribution board of a {@link ProjectLayout}. */
export interface BoardLayout {
  code: string;
  name?: string;
  number?: string;
  suppliedFrom?: string;
  systemType?: string;
  phases?: string;
  location?: string;
  locationDescription?: string;
  circuits?: CircuitLayout[];
}

/** Compact project layout for {@link buildProject}. Codes must be unique within their level. */
export interface ProjectLayout {
  code: string;
  name?: string;
  region?: string;
  template?: string;
  certificateType?: string;
  status?: string;
  orderNo?: string;
  client?: PartyLayout;
  site?: PartyLayout;
  boards?: BoardLayout[];
}

// The Python package uses snake_case keys in its JSON layouts; accept both spellings.
const SNAKE_CASE_KEYS: Record<string, string> = {
  postal_code: "postalCode",
  supplied_from: "suppliedFrom",
  system_type: "systemType",
  location_description: "locationDescription",
  test_points: "testPoints",
  certificate_type: "certificateType",
  order_no: "orderNo",
};

/** Convert the snake_case keys of a layout written for the Python package to camelCase. */
export function normalizeLayout<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => normalizeLayout(v)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [SNAKE_CASE_KEYS[k] ?? k, normalizeLayout(v)]),
  ) as T;
}

const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

function address(p: PartyLayout = {}): Address {
  return {
    addressId: "",
    street: text(p.street),
    city: text(p.city),
    postalCode: text(p.postalCode),
    country: text(p.country),
    gpsData: text(p.gps),
    contactPerson: text(p.contact),
    email: text(p.email),
    phone: text(p.phone),
    fax: text(p.fax),
  };
}

function party(p: PartyLayout = {}): {
  code: string;
  name: string;
  lastUpdateTimestamp: number;
  address: Address;
} {
  const name = text(p.name) || DEFAULT_PARTY;
  return { code: text(p.code) || name, name, lastUpdateTimestamp: 0, address: address(p) };
}

function protectiveDevice(): ProtectiveDevice {
  return {
    protectiveDeviceRoe: { typeRoe: "", nrOfPhases: "", currentRating: "" },
    protectiveDeviceUk: { typeUk: "", ratedCurrent: "", bsEN: "", breakingCap: "", maxPermittedZs: "" },
  };
}

const location = (name?: string, description?: string): LocationTag => ({
  locationTagName: text(name),
  locationTagDescription: text(description),
});

function codeAndName(
  item: { code: string; name?: string },
  kind: string,
  seen: Set<string>,
): [string, string] {
  const code = text(item.code).trim();
  if (!code) throw new Error(`Every ${kind} needs a code.`);
  if (seen.has(code)) throw new Error(`Duplicate ${kind} code ${JSON.stringify(code)}.`);
  seen.add(code);
  return [code, text(item.name) || code];
}

function testPoint(item: TestPointLayout, seen: Set<string>, nowMs: number): TestPoint {
  const [code, name] = codeAndName(item, "test point", seen);
  return {
    code,
    name,
    testPointId: "",
    lastUpdateTimestamp: nowMs,
    testPointTextNotes: [],
    testPointTests: [],
  };
}

function circuit(item: CircuitLayout, seen: Set<string>, nowMs: number): Circuit {
  const [code, name] = codeAndName(item, "circuit", seen);
  const pointCodes = new Set<string>();
  return {
    code,
    name,
    circuitId: "",
    lastUpdateTimestamp: nowMs,
    circuitDescription: {
      circuitNumber: text(item.number),
      locationTagCircuit: location(item.location, item.locationDescription),
      protectiveDevice: protectiveDevice(),
      rcd: {
        rcdRoe: { typeRoe: "", nominalCurrent: "", nominalTripCurrent: "" },
        rcdUk: { bsEN: "", typeUk: "", rating: "", rcdIdeltaN: "" },
      },
      conductor: {
        conductorRoe: { typeRoe: "", numberOfWires: "", cpcMm2: "" },
        conductorUk: { typeUk: "", refMethod: "", numberOfPoints: "", liveMm2: "", cpcMm2: "" },
      },
      description: text(item.description),
    },
    circuitTextNotes: [],
    circuitTests: [],
    testPoints: (item.testPoints ?? []).map((p) => testPoint(p, pointCodes, nowMs)),
  };
}

function board(item: BoardLayout, seen: Set<string>, nowMs: number): DistributionBoard {
  const [code, name] = codeAndName(item, "distribution board", seen);
  const circuitCodes = new Set<string>();
  return {
    code,
    name,
    distributionBoardId: "",
    lastUpdateTimestamp: nowMs,
    distributionBoardDescription: {
      distributionNumber: text(item.number),
      suppliedFrom: text(item.suppliedFrom),
      systemType: text(item.systemType) || DEFAULT_SYSTEM_TYPE,
      nrOfPhases: text(item.phases) || DEFAULT_PHASES,
      distributionBoardProtectiveDevice: protectiveDevice(),
      locationTagDistributionBoard: location(item.location, item.locationDescription),
    },
    spd: { T1: false, T2: false, T3: false },
    distributionBoardTextNotes: [],
    distributionBoardTests: [],
    circuits: (item.circuits ?? []).map((c) => circuit(c, circuitCodes, nowMs)),
  };
}

/**
 * Build a full project record (`{ data: { … } }`) from a compact layout. Layouts written for
 * the Python package (snake_case keys such as `test_points`) are accepted as well.
 *
 * Timestamps use the tester convention (local wall-clock time as Unix time, milliseconds).
 */
export function buildProject(layout: ProjectLayout, options: { now?: Date } = {}): QueegProject {
  layout = normalizeLayout(layout);
  const code = text(layout.code).trim();
  if (!code) throw new Error("The project needs a code.");
  const nowMs = toTesterSeconds(options.now) * 1000;
  const boardCodes = new Set<string>();
  const boards = (layout.boards ?? []).map((b) => board(b, boardCodes, nowMs));
  const nodes = boards.length + boards.reduce((n, b) => n + b.circuits.length, 0);
  if (nodes > MAX_NODES) {
    throw new Error(
      `Too many distribution boards and circuits (${nodes}); the tester accepts at most ${MAX_NODES}.`,
    );
  }
  const project: Projects = {
    projectCode: code,
    projectName: text(layout.name) || code,
    projectId: "",
    inspectionTemplateReference: text(layout.template) || DEFAULT_TEMPLATE,
    region: text(layout.region) || DEFAULT_REGION,
    creationDate: nowMs,
    lastUpdateTimestamp: nowMs,
    lastUpdateMeasurementTimestamp: 0,
    projectDescription: {
      projectDescriptionId: "",
      certificateType: text(layout.certificateType) || DEFAULT_CERTIFICATE_TYPE,
      status: text(layout.status) || DEFAULT_STATUS,
      orderNo: text(layout.orderNo),
    },
    client: { ...withId(party(layout.client), "clientId") },
    site: { ...withId(party(layout.site), "siteId") },
    visualChecks: { lastUpdateTimestamp: 0, predefined: [], custom: [] },
    distributionBoards: boards,
  } as Projects;
  return { data: { version: WRITE_VERSION, projects: [project] } };
}

function withId<K extends string>(
  p: ReturnType<typeof party>,
  idField: K,
): ReturnType<typeof party> & Record<K, string> {
  return {
    code: p.code,
    name: p.name,
    [idField]: "",
    lastUpdateTimestamp: p.lastUpdateTimestamp,
    address: p.address,
  } as ReturnType<typeof party> & Record<K, string>;
}

/** Encode a full project record as a deflate Avro container, as `QWP` expects it. */
export function encodeProject(project: QueegProject, options: WriteContainerOptions = {}): Uint8Array {
  try {
    return writeContainer(QUEEG_PROJECT_SCHEMA, [project], options);
  } catch (err) {
    throw new Error(`The project does not match the tester's project schema: ${(err as Error).message}`);
  }
}

/** Return the project code of a full project record. */
export function projectCodeOf(project: QueegProject): string {
  const code = project?.data?.projects?.[0]?.projectCode;
  if (code === undefined) throw new Error("Not a project record: expected data.projects[0].projectCode.");
  return String(code);
}
