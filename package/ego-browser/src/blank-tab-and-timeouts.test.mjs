import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CdpRequestTimeoutError,
  PageUnresponsiveError,
} from "../dist/src/browser-runtime.js";
import { captureScreenshotForSession } from "../dist/src/driver/observe.js";
import { NativeOperationGate } from "../dist/src/native-gate.js";
import {
  createTaskSpaceHandle,
  isBlankTabUrl,
  PageEvaluationTimeoutError,
} from "../dist/src/page-model.js";
import { PageLedgerStore } from "../dist/src/page-ledger.js";
import { PageRefRegistry } from "../dist/src/page-ref-registry.js";
import { resetRoundStatus } from "../dist/src/round-status.js";
import { setOverrides } from "../dist/src/state.js";

function createTestServices(
  rootDir,
  { tabs = [], cdp, now = () => 1000 } = {},
) {
  const ledger = new PageLedgerStore({ rootDir });
  return {
    ledger,
    pageRefs: new PageRefRegistry(),
    gate: {
      withSpace: (_id, op) => op({ spaceId: 1 }),
      withPage: (page, op) =>
        op({ spaceId: page.spaceId, targetId: page.targetId, sessionId: "s1" }),
    },
    async createTab() {
      return "t-anchor";
    },
    async listTabs() {
      return tabs;
    },
    async probeAgentControl() {
      return true;
    },
    async handOffTaskSpace() {},
    async completeTaskSpace() {},
    async closeTaskSpace() {},
    cdp: cdp || (async () => ({})),
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
    async withTemporaryClipboardText(_c, action) {
      return action();
    },
    async snapshot() {
      return { content: "", refs: [] };
    },
    screenshot: captureScreenshotForSession,
    pendingDialog() {
      return null;
    },
    prepareFileChooser() {
      return { wait: async () => null, dispose() {} };
    },
    drainEvents() {
      return [];
    },
    async ensureNetworkTracking() {},
    async pageNetworkSessions() {
      return ["s1"];
    },
    networkActivity() {
      return { tracking: true, inflight: 0, lastActivityAt: 0 };
    },
    async ensureSession() {
      return "s1";
    },
    async ensureFrameSessions() {
      return new Map();
    },
    invalidateSession() {},
    setPreferredTarget() {},
    supportsBackgroundPageDiscovery: () => false,
    async ensureTargetDiscovery() {
      return false;
    },
    subscribeBrowserEvents: () => () => {},
    subscribePageEvents: () => () => {},
    prepareDownload() {
      throw new Error("unused");
    },
    now,
    sleep: async () => {},
    platform: "darwin",
    pageBudget: 8,
  };
}

test("isBlankTabUrl recognizes all blank and new-tab placeholder URLs", () => {
  for (const url of [
    undefined,
    null,
    "",
    "  ",
    "about:blank",
    "ABOUT:BLANK",
    "chrome://newtab",
    "chrome://newtab/",
    "chrome://new-tab-page",
    "chrome://new-tab-page/",
    "ego://newtab",
    "ego://newtab/",
  ]) {
    assert.equal(
      isBlankTabUrl(url),
      true,
      `expected blank URL: ${String(url)}`,
    );
  }
  for (const url of [
    "https://example.com/",
    "http://localhost:3000/",
    "chrome://settings/",
    "file:///tmp/index.html",
  ]) {
    assert.equal(isBlankTabUrl(url), false, `expected real URL: ${url}`);
  }
});

test("TaskSpace.finish treats chrome://new-tab-page/ and ego://newtab/ anchors like about:blank", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-blank-tab-"));
  try {
    const liveTabs = [
      { targetId: "t-user", url: "https://example.com/keep", active: false },
      { targetId: "t-ntp", url: "chrome://new-tab-page/", active: false },
      { targetId: "t-ego", url: "ego://newtab/", active: true },
    ];
    const closedTargets = [];
    const services = createTestServices(rootDir, {
      tabs: liveTabs,
      async cdp(method, params) {
        if (method === "Target.closeTarget") {
          closedTargets.push(params.targetId);
          const idx = liveTabs.findIndex((t) => t.targetId === params.targetId);
          if (idx >= 0) liveTabs.splice(idx, 1);
          return { success: true };
        }
        return {};
      },
    });
    await services.ledger.initializeCreatedSpace(1, "t-user");
    await services.ledger.keepUnmanaged(1, "t-ntp", "agent");
    await services.ledger.keepUnmanaged(1, "t-ego", "agent");

    const task = createTaskSpaceHandle(
      { id: 1, name: "blank-test", ownership: "agent" },
      services,
    );
    const receipt = await task.finish({ keep: ["p1"] });
    assert.deepEqual(closedTargets.sort(), ["t-ego", "t-ntp"]);
    assert.deepEqual(receipt.keptManagedLabels, ["p1"]);
    resetRoundStatus();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("page.evaluate preserves 2-arg compatibility, threads 3-arg options.timeout, and avoids short-timeout misclassification", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-eval-opt-"));
  try {
    const cdpCalls = [];
    let throwInternalMode = "none";
    let nowValue = 1000;
    const services = createTestServices(rootDir, {
      tabs: [{ targetId: "t1", url: "https://example.com/", active: true }],
      now: () => nowValue,
      async cdp(method, params, _sessionId, timeoutMs) {
        cdpCalls.push({ method, params, timeoutMs });
        if (method === "Runtime.evaluate") {
          if (params.expression === "1") return { result: { value: 1 } };
          if (throwInternalMode === "immediate") {
            throw new Error("Internal error");
          }
          if (throwInternalMode === "delayed") {
            nowValue += 40;
            throw new Error("Internal error");
          }
          return {
            result: {
              value: params.expression.includes("cfg.timeout") ? 123 : "ok",
            },
          };
        }
        return {};
      },
    });
    await services.ledger.initializeCreatedSpace(1, "t1");
    const task = createTaskSpaceHandle(
      { id: 1, name: "eval-test", ownership: "agent" },
      services,
    );
    const page = task.page("p1");

    // 2 args: { timeout: 123 } MUST be passed as `argument`
    const twoArg = await page.evaluate((cfg) => cfg.timeout, { timeout: 123 });
    assert.equal(twoArg, 123);
    const twoArgCall = cdpCalls.findLast(
      (c) => c.method === "Runtime.evaluate",
    );
    assert.ok(twoArgCall.params.timeout > 1000);

    // 3 args with string + undefined placeholder
    const threeArgStr = await page.evaluate("1 + 1", undefined, {
      timeout: 500,
    });
    assert.equal(threeArgStr, "ok");
    const threeArgStrCall = cdpCalls.findLast(
      (c) => c.method === "Runtime.evaluate",
    );
    assert.equal(threeArgStrCall.params.timeout, 500);
    assert.equal(threeArgStrCall.timeoutMs, 1500);

    // Immediate or near-deadline "Internal error" under short timeout (50ms) must NOT guess executionStopped
    for (const mode of ["immediate", "delayed"]) {
      throwInternalMode = mode;
      await assert.rejects(
        () => page.evaluate(() => 1, undefined, { timeout: 50 }),
        (err) => {
          assert.equal(err instanceof PageEvaluationTimeoutError, false);
          assert.equal(err.message, "Internal error");
          return true;
        },
      );
    }
    throwInternalMode = "none";

    // Invalid option
    await assert.rejects(
      () => page.evaluate("1 + 1", undefined, { timeout: 0 }),
      /timeout must be a positive number of milliseconds/,
    );
    await assert.rejects(
      () => page.evaluate(() => 1, undefined, { extra: true }),
      /unknown option: extra/,
    );
    resetRoundStatus();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("page.evaluate reports configured timeoutMs on both execution deadline and transport timeout", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-eval-to-"));
  try {
    let mode = "deadline";
    const services = createTestServices(rootDir, {
      tabs: [{ targetId: "t1", url: "https://example.com/", active: true }],
      async cdp(method, params) {
        if (method === "Runtime.evaluate") {
          if (params.expression === "1") return { result: { value: 1 } };
          if (mode === "deadline") {
            throw new Error("Execution was terminated");
          }
          throw new CdpRequestTimeoutError("Runtime.evaluate", 1250, "s1");
        }
        return {};
      },
    });
    await services.ledger.initializeCreatedSpace(1, "t1");
    const task = createTaskSpaceHandle(
      { id: 1, name: "eval-timeout", ownership: "agent" },
      services,
    );
    const page = task.page("p1");

    await assert.rejects(
      () => page.evaluate(() => 1, undefined, { timeout: 250 }),
      (err) =>
        err instanceof PageEvaluationTimeoutError &&
        err.code === "EGO_PAGE_EVALUATION_TIMED_OUT" &&
        err.timeoutMs === 250 &&
        err.executionStopped === true,
    );

    mode = "transport";
    await assert.rejects(
      () => page.evaluate(async () => {}, undefined, { timeout: 300 }),
      (err) =>
        err instanceof PageEvaluationTimeoutError &&
        err.code === "EGO_PAGE_EVALUATION_TIMED_OUT" &&
        err.timeoutMs === 1300 &&
        err.executionTimeoutMs === 300 &&
        /1300ms/.test(err.message) &&
        /execution budget 300ms/.test(err.message) &&
        err.executionStopped === false &&
        err.pageResponsive === true,
    );
    resetRoundStatus();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("page.screenshot with explicit timeout stays read-only across activation and capture without stopping navigations", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-shot-to-"));
  const recordedTimeouts = [];
  const activateTimeouts = [];
  let nowValue = 1000;
  let responsiveJs = true;
  let failCapture = false;
  let failActivate = false;
  const restore = setOverrides({
    now: () => nowValue,
    async writeFile() {},
    async cdpOverride(method, _params, _sessionId, timeoutMs) {
      if (method === "Runtime.evaluate") {
        nowValue += 200;
        return { result: { value: 2 } };
      }
      if (method === "Page.captureScreenshot") {
        recordedTimeouts.push(timeoutMs);
        if (failCapture) {
          throw new CdpRequestTimeoutError(
            "Page.captureScreenshot",
            timeoutMs,
            "s1",
          );
        }
        return { data: Buffer.from("png").toString("base64") };
      }
      return {};
    },
  });
  try {
    const stops = [];
    const services = createTestServices(rootDir, {
      tabs: [{ targetId: "t1", url: "https://example.com/", active: true }],
      now: () => nowValue,
      async cdp(method, params, _sessionId, timeoutMs) {
        if (method === "Target.activateTarget") {
          activateTimeouts.push(timeoutMs);
          if (failActivate) {
            throw new CdpRequestTimeoutError(
              "Target.activateTarget",
              timeoutMs,
            );
          }
          return {};
        }
        if (
          method === "Runtime.evaluate" &&
          params.expression === "document.readyState"
        ) {
          if (responsiveJs) return { result: { value: "complete" } };
          throw new CdpRequestTimeoutError("Runtime.evaluate", 1000, "s1");
        }
        if (method === "Page.stopLoading") {
          stops.push(true);
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { url: "https://example.com/" } } };
        }
        return {};
      },
    });
    await services.ledger.initializeCreatedSpace(1, "t1");
    const task = createTaskSpaceHandle(
      { id: 1, name: "shot-test", ownership: "agent" },
      services,
    );
    const page = task.page("p1");

    await page.screenshot({
      path: join(rootDir, "ok.png"),
      clip: { x: 0, y: 0, width: 100, height: 100 },
      timeout: 5000,
    });
    assert.deepEqual(activateTimeouts, [5000]);
    assert.deepEqual(recordedTimeouts, [4800]);

    // Target.activateTarget timeout honors explicit timeout and marks read-only retryable
    failActivate = true;
    await assert.rejects(
      () => page.screenshot({ timeout: 150 }),
      (err) =>
        err instanceof CdpRequestTimeoutError &&
        err.code === "EGO_CDP_REQUEST_TIMEOUT" &&
        err.method === "Target.activateTarget" &&
        err.timeoutMs === 150 &&
        err.mayHaveLateEffects === false &&
        err.retryable === true &&
        /150ms/.test(err.message),
    );
    failActivate = false;

    await assert.rejects(
      () => page.screenshot({ timeout: 0 }),
      /timeout must be a positive number of milliseconds/,
    );

    failCapture = true;
    responsiveJs = true;
    await assert.rejects(
      () =>
        page.screenshot({
          clip: { x: 0, y: 0, width: 100, height: 100 },
          timeout: 1700,
        }),
      (err) =>
        err instanceof PageUnresponsiveError &&
        err.code === "EGO_PAGE_UNRESPONSIVE" &&
        err.waitedMs === 1500 &&
        err.stopped === false &&
        err.mayHaveLateEffects === false &&
        err.retryable === true &&
        /read-only/.test(err.message) &&
        /larger \{ timeout \}/.test(err.message) &&
        /smaller \{ clip \}/.test(err.message),
    );
    assert.equal(stops.length, 0);

    // Explicit timeout + unresponsive probe MUST NOT call Page.stopLoading
    responsiveJs = false;
    await assert.rejects(
      () =>
        page.screenshot({
          clip: { x: 0, y: 0, width: 100, height: 100 },
          timeout: 1700,
        }),
      (err) =>
        err instanceof PageUnresponsiveError &&
        err.code === "EGO_PAGE_UNRESPONSIVE" &&
        err.waitedMs === 1500 &&
        err.stopped === false &&
        err.mayHaveLateEffects === false &&
        err.retryable === true &&
        /No navigation was stopped/.test(err.message) &&
        /read-only/.test(err.message),
    );
    assert.equal(stops.length, 0);

    // Default screenshot (without explicit timeout) stopping a pending navigation must NOT claim no side effects
    await assert.rejects(
      () =>
        page.screenshot({
          clip: { x: 0, y: 0, width: 100, height: 100 },
        }),
      (err) =>
        err instanceof PageUnresponsiveError &&
        err.code === "EGO_PAGE_UNRESPONSIVE" &&
        err.stopped === true &&
        err.mayHaveLateEffects === undefined &&
        err.retryable === true &&
        !/no side effects/i.test(err.message) &&
        /stalled pending navigation was stopped/.test(err.message),
    );
    assert.equal(stops.length, 1);

    resetRoundStatus();
  } finally {
    restore();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("page.screenshot({ timeout }) shares one deadline across gate session setup and Target.activateTarget", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "ego-shot-budget-"));
  try {
    let nowValue = 1000;
    const ensureTimeouts = [];
    const activateTimeouts = [];
    const gate = new NativeOperationGate({
      async selectSpace() {},
      async ensureSession(_targetId, timeoutMs) {
        ensureTimeouts.push(timeoutMs);
        nowValue += 140;
        return "s1";
      },
    });
    const services = createTestServices(rootDir, {
      tabs: [{ targetId: "t1", url: "https://example.com/", active: true }],
      now: () => nowValue,
      async cdp(method, _params, _sessionId, timeoutMs) {
        if (method === "Target.activateTarget") {
          activateTimeouts.push(timeoutMs);
          throw new CdpRequestTimeoutError("Target.activateTarget", timeoutMs);
        }
        return {};
      },
    });
    services.gate = gate;
    await services.ledger.initializeCreatedSpace(1, "t1");
    const task = createTaskSpaceHandle(
      { id: 1, name: "budget-test", ownership: "agent" },
      services,
    );
    const page = task.page("p1");

    await assert.rejects(
      () => page.screenshot({ timeout: 150 }),
      (err) =>
        err instanceof CdpRequestTimeoutError &&
        err.code === "EGO_CDP_REQUEST_TIMEOUT" &&
        err.method === "Target.activateTarget" &&
        err.timeoutMs === 10 &&
        err.mayHaveLateEffects === false &&
        err.retryable === true,
    );
    assert.deepEqual(ensureTimeouts, [150]);
    assert.deepEqual(activateTimeouts, [10]);
    resetRoundStatus();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
