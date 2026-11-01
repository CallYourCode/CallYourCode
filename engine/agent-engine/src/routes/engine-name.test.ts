import {afterAll, afterEach, beforeEach, expect, test} from "bun:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {serveRoutes} from "../test-utils/serve-routes.ts";
import {healthRoutes} from "./health.ts";
import {engineName, setEngineName, setDefaultVoice, setManualOrder, loadSessionState, resetForTest} from "../sessions/session-state.ts";
import {clients} from "../transport/wire.ts";
import type {Sock} from "../transport/sock.ts";

const old = process.env.CYC_DATA_DIR;
let root: string;
const srv = serveRoutes({groups: [(ctx, req, url, path, server) => healthRoutes(
  ctx, req, url, path,
  req.headers.has("x-test-peer")
    ? {requestIP: () => ({address: req.headers.get("x-test-peer")!})} as unknown as import("bun").Server
    : server,
)]});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cyc-engine-name-"));
  process.env.CYC_DATA_DIR = root;
  resetForTest();
});
afterEach(() => {
  clients.clear();
  resetForTest();
  if (old === undefined) delete process.env.CYC_DATA_DIR; else process.env.CYC_DATA_DIR = old;
  rmSync(root, {recursive: true, force: true});
});
afterAll(() => srv.stop());

test("name is validated, persisted before broadcast, and restored on boot", async () => {
  const frames: unknown[] = [];
  clients.add({send: (s: string) => frames.push(JSON.parse(s)), data: {}} as unknown as Sock);
  expect((await srv.post("/engine/name", {name: "  Studio  "})).status).toBe(200);
  expect(engineName()).toBe("Studio");
  expect((await Bun.file(join(root, "settings.json")).json()).name).toBe("Studio");
  expect(frames).toContainEqual({t: "host", user: "tester", host: "probe", name: "Studio"});
  for (const name of [null, 7, "x".repeat(41), "line\nbreak", "nul\u0000"]) {
    expect((await srv.post("/engine/name", {name})).status).toBe(400);
    expect(engineName()).toBe("Studio");
  }
  expect(frames).toHaveLength(1);
  resetForTest();
  await loadSessionState({} as Parameters<typeof loadSessionState>[0]);
  expect(engineName()).toBe("Studio");
  expect((await srv.post("/engine/name", {name: " <b>Work</b> "})).status).toBe(200);
  expect(engineName()).toBe("<b>Work</b>");
  expect((await srv.post("/engine/name", {name: "   "})).status).toBe(200);
  expect(engineName()).toBe("");
  expect((await Bun.file(join(root, "settings.json")).json()).name).toBe("");
});

test("a failed disk write neither changes the confirmed name nor broadcasts", async () => {
  await setEngineName("Studio");
  const frames: unknown[] = [];
  clients.add({send: (s: string) => frames.push(JSON.parse(s)), data: {}} as unknown as Sock);
  process.env.CYC_DATA_DIR = join(root, "settings.json", "directory");
  expect((await srv.post("/engine/name", {name: "Not saved"})).status).toBe(500);
  expect(engineName()).toBe("Studio");
  expect(frames).toHaveLength(0);
});

test("name and existing voice/order settings share one serialized durable writer", async () => {
  await Bun.write(join(root, "settings.json"), JSON.stringify({futureField: 7}));
  await loadSessionState({} as Parameters<typeof loadSessionState>[0]);
  const first = setEngineName("First");
  setDefaultVoice("scratch-voice");
  setManualOrder(["agent-one"]);
  const second = setEngineName("Second");
  await Promise.all([first, second]);
  expect(await Bun.file(join(root, "settings.json")).json()).toMatchObject({
    futureField: 7, name: "Second", defaultVoice: "scratch-voice", order: ["agent-one"],
  });
});


test("unpaired plain HTTP peers cannot rename the deployment", async () => {
  const result = await srv.post("/engine/name", {name: "Peer rename"}, {
    headers: {"x-test-peer": "100.100.100.100"},
  });
  expect(result.status).toBe(403);
  expect(engineName()).toBe("");
  expect(await Bun.file(join(root, "settings.json")).exists()).toBe(false);
});
