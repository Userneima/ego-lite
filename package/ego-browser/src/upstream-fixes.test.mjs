import test from "node:test";
import assert from "node:assert/strict";

import { browserCdp, invalidateSession } from "../dist/src/browser-runtime.js";
import { cdp } from "../dist/src/cdp-eval.js";
import {
  ProfileWideCdpBlockedError,
  resetKnownExtensionTargetsForTest,
} from "../dist/src/cdp-safety-guard.js";
import {
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
} from "../dist/src/page-model.js";
import { PageRefRegistry } from "../dist/src/page-ref-registry.js";

function withMockRuntime(fn, { onRequest } = {}) {
  const previousEgo = globalThis.ego;
  const sent = [];
  const runtime = {
    async listTabs() {
      return {
        tabs: [
          {
            targetId: "t1",
            active: true,
            title: "Site",
            url: "https://example.com/",
          },
        ],
      };
    },
    sendCDPMessage(payload) {
      const req = JSON.parse(payload);
      sent.push(req);
      const reply = onRequest?.(req, runtime) ?? { result: {} };
      queueMicrotask(() =>
        runtime.onCDPMessage?.(
          JSON.stringify({
            id: req.id,
            ...(reply.error
              ? { error: reply.error }
              : { result: reply.result ?? {} }),
          }),
        ),
      );
    },
  };
  globalThis.ego = runtime;
  invalidateSession();
  resetKnownExtensionTargetsForTest();
  return Promise.resolve()
    .then(() => fn({ runtime, sent }))
    .finally(() => {
      invalidateSession();
      resetKnownExtensionTargetsForTest();
      if (previousEgo === undefined) delete globalThis.ego;
      else globalThis.ego = previousEgo;
    });
}

function makeServices({
  spaceId = 1,
  initialTargets = {
    p1: { targetId: "t1", openedBy: "agent", createdInTask: true },
  },
  tabs = [{ targetId: "t1", url: "https://example.com/", active: true }],
  events = new Set(),
  calls = [],
  onCdp,
  onPrepareFileChooser,
  onPrepareDownload,
} = {}) {
  const ledgerState = {
    spaceId,
    nextLabel: Object.keys(initialTargets).length + 1,
    usedLabels: Object.keys(initialTargets),
    releasedLabels: [],
    initialized: true,
    userControlPending: false,
    unmanagedTargets: {},
    retainedTargets: [],
    budgetTracked: true,
    pages: { ...initialTargets },
  };
  const ledger = {
    async read() {
      return {
        ...ledgerState,
        pages: { ...ledgerState.pages },
        unmanagedTargets: { ...ledgerState.unmanagedTargets },
      };
    },
    async getPage(_sid, label) {
      const entry = ledgerState.pages[label];
      return entry ? { label, ...entry } : undefined;
    },
    async addPage(_sid, targetId, { openedBy = "agent" } = {}) {
      const label = `p${ledgerState.nextLabel++}`;
      const page = { label, targetId, openedBy, createdInTask: true };
      ledgerState.pages[label] = { targetId, openedBy, createdInTask: true };
      calls.push(["addPage", spaceId, targetId]);
      return page;
    },
    async touchActivity() {},
    async setPageRefs() {},
  };
  return {
    ledger,
    pageRefs: new PageRefRegistry(),
    gate: {
      async withSpace(id, op) {
        calls.push(["withSpace", id]);
        return op({ spaceId: id });
      },
      async withPage(_page, op) {
        return op({ spaceId, targetId: tabs[0].targetId, sessionId: "s1" });
      },
    },
    async createTab() {
      return "t-new";
    },
    async listTabs() {
      calls.push(["listTabs", spaceId]);
      return tabs.map((t) => ({ ...t }));
    },
    async probeAgentControl() {
      return true;
    },
    async handOffTaskSpace() {},
    async completeTaskSpace() {},
    async closeTaskSpace() {},
    async cdp(method, params = {}, sessionId, timeoutMs, safetyOptions) {
      calls.push(["cdp", spaceId, method, params]);
      if (onCdp)
        return onCdp(method, params, sessionId, timeoutMs, safetyOptions);
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              readyState: "complete",
              visible: true,
              idleMs: 1_000,
              framesLoading: false,
            },
          },
        };
      }
      return {};
    },
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
    async withTemporaryClipboardText(_content, action) {
      return action();
    },
    async snapshot() {
      return { content: "", refs: [] };
    },
    async screenshot() {
      return "/tmp/shot.png";
    },
    pendingDialog() {
      return null;
    },
    prepareFileChooser(sessionId, options) {
      calls.push(["prepareFileChooser", sessionId, options]);
      if (onPrepareFileChooser) return onPrepareFileChooser(sessionId, options);
      return {
        ready: Promise.resolve(),
        event: new Promise(() => {}),
        peek: () => undefined,
        dispose: async () => {},
      };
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
    supportsBackgroundPageDiscovery: () => true,
    async ensureTargetDiscovery() {
      return true;
    },
    subscribeBrowserEvents(listener) {
      events.add(listener);
      return () => events.delete(listener);
    },
    subscribePageEvents: () => () => {},
    prepareDownload(targetId, options) {
      calls.push(["prepareDownload", targetId, options]);
      if (onPrepareDownload) return onPrepareDownload(targetId, options);
      return {
        ready: async () => {},
        event: new Promise(() => {}),
        dispose: async () => {},
      };
    },
    now: () => 1_000,
    sleep: async () => {},
    platform: "darwin",
    pageBudget: 8,
  };
}

test("#915 background popup discovery ignores foreign openerId without acquiring space gate", async () => {
  const calls = [];
  const listeners = new Set();
  const tabsA = [{ targetId: "tA1", url: "https://a.test/", active: true }];
  const tabsB = [{ targetId: "tB1", url: "https://b.test/", active: true }];

  const servicesA = makeServices({
    spaceId: 1,
    initialTargets: {
      p1: { targetId: "tA1", openedBy: "agent", createdInTask: true },
    },
    tabs: tabsA,
    events: listeners,
    calls,
  });
  const servicesB = makeServices({
    spaceId: 2,
    initialTargets: {
      p1: { targetId: "tB1", openedBy: "agent", createdInTask: true },
    },
    tabs: tabsB,
    events: listeners,
    calls,
  });

  const taskA = createTaskSpaceHandle(
    { id: 1, name: "space-a", ownership: "agent" },
    servicesA,
  );
  const taskB = createTaskSpaceHandle(
    { id: 2, name: "space-b", ownership: "agent" },
    servicesB,
  );

  await initializeTaskSpaceHandle(taskA);
  await initializeTaskSpaceHandle(taskB);
  calls.length = 0;

  tabsB.push({
    targetId: "tB2",
    url: "https://b.test/popup",
    openerId: "tB1",
    active: false,
  });
  for (const listener of [...listeners]) {
    listener({
      method: "Target.targetCreated",
      params: {
        targetInfo: {
          targetId: "tB2",
          type: "page",
          openerId: "tB1",
          url: "https://b.test/popup",
        },
      },
    });
  }
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    calls.some(
      (c) => (c[0] === "withSpace" || c[0] === "listTabs") && c[1] === 1,
    ),
    false,
    "foreign space 1 must not enter gate or call listTabs",
  );
  assert.deepEqual(
    calls.filter((c) => c[0] === "addPage"),
    [["addPage", 2, "tB2"]],
  );

  await taskA.finish({ keep: [] }).catch(() => {});
  await taskB.finish({ keep: [] }).catch(() => {});
});

test("#917 separate task.page(label) handles share file chooser and download waiters", async () => {
  const calls = [];
  let activeChooser = false;
  let resolveChooser;
  let armedDownloadCount = 0;
  let resolveDownload;

  const services = makeServices({
    spaceId: 3,
    calls,
    onPrepareFileChooser(_sessionId, { cancel }) {
      if (activeChooser) {
        throw new Error("duplicate fileChooser interception");
      }
      activeChooser = true;
      return {
        ready: Promise.resolve(),
        event: new Promise((resolve) => {
          resolveChooser = resolve;
        }),
        peek: () => undefined,
        async dispose() {
          activeChooser = false;
        },
      };
    },
    onPrepareDownload(targetId) {
      return {
        async ready() {
          armedDownloadCount += 1;
        },
        event: new Promise((resolve) => {
          resolveDownload = resolve;
        }),
        async dispose() {},
      };
    },
  });

  const task = createTaskSpaceHandle(
    { id: 3, name: "waiters", ownership: "agent" },
    services,
  );

  // FileChooser armed on one task.page("p1") handle is visible to a second task.page("p1") handle.
  const chooserPromise = task.page("p1").waitForFileChooser({ timeout: 2_000 });
  await task.page("p1").keyboard.press("Enter");
  resolveChooser({ backendNodeId: 12, mode: "selectSingle" });
  const chooser = await chooserPromise;
  assert.equal(chooser.isMultiple(), false);
  await chooser.setFiles("/tmp/dummy.txt");
  const fcCalls = calls.filter((c) => c[0] === "prepareFileChooser");
  assert.equal(fcCalls.length, 1);
  assert.equal(fcCalls[0][2].cancel, false);

  // Download waiter armed on one handle blocks duplicate waiter on another handle and arms on action.
  const dlPromise = task
    .page("p1")
    .waitForEvent("download", { timeout: 2_000 });
  assert.throws(
    () => task.page("p1").waitForEvent("download", { timeout: 2_000 }),
    /already has an active download wait/,
  );
  await task.page("p1").keyboard.press("Enter");
  assert.ok(armedDownloadCount >= 1);
  resolveDownload({
    url: "https://example.com/file.bin",
    suggestedFilename: "file.bin",
    finished: Promise.resolve(),
    async saveAs() {},
    async path() {
      return "/tmp/file.bin";
    },
    async failure() {
      return null;
    },
    async cancel() {},
    async delete() {},
  });
  const download = await dlPromise;
  assert.equal(download.suggestedFilename(), "file.bin");
});

test("#848 CDP command errors preserve method, code, and data", async () => {
  await withMockRuntime(
    async () => {
      await assert.rejects(
        () =>
          browserCdp("Page.captureScreenshot", { clip: { x: "bad" } }, "s1"),
        (err) => {
          assert.equal(
            err.message,
            "Page.captureScreenshot: Invalid parameters (Failed to deserialize params.clip.x)",
          );
          assert.equal(err.method, "Page.captureScreenshot");
          assert.equal(err.code, -32602);
          assert.equal(err.data, "Failed to deserialize params.clip.x");
          assert.equal(err.sessionId, "s1");
          return true;
        },
      );
    },
    {
      onRequest(req) {
        if (req.method === "Page.captureScreenshot") {
          return {
            error: {
              code: -32602,
              message: "Invalid parameters",
              data: "Failed to deserialize params.clip.x",
            },
          };
        }
        return { result: {} };
      },
    },
  );
});

test("#854 extension targets are filtered from Target.getTargets and blocked across attach/create/browser-target", async () => {
  const sampleTargets = [
    { targetId: "t1", type: "page", url: "https://example.com/" },
    {
      targetId: "pdf-frame",
      type: "iframe",
      url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
    },
    {
      targetId: "ext-sw",
      type: "service_worker",
      url: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/background.js",
    },
    {
      targetId: "ext-page",
      type: "page",
      url: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/vault.html",
    },
  ];

  await withMockRuntime(
    async () => {
      // User-facing cdp() keeps regular pages and built-in Chromium PDF viewer, filtering third-party extensions.
      const filtered = await cdp("Target.getTargets", {});
      assert.deepEqual(filtered.targetInfos, [
        sampleTargets[0],
        sampleTargets[1],
      ]);

      // Explicit allowProfileWide sees all targets.
      const unfiltered = await cdp("Target.getTargets", {}, undefined, {
        allowProfileWide: true,
      });
      assert.equal(unfiltered.targetInfos.length, 4);

      // Attaching/activating/closing a known extension targetId or messaging it directly is blocked.
      for (const [method, params] of [
        ["Target.attachToTarget", { targetId: "ext-sw", flatten: true }],
        ["Target.activateTarget", { targetId: "ext-page" }],
        ["Target.closeTarget", { targetId: "ext-page" }],
        [
          "Target.sendMessageToTarget",
          {
            targetId: "ext-sw",
            message: JSON.stringify({
              method: "Runtime.evaluate",
              params: { expression: "1" },
            }),
          },
        ],
        [
          "Target.createTarget",
          {
            url: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/vault.html",
          },
        ],
        ["Target.attachToBrowserTarget", {}],
      ]) {
        await assert.rejects(
          () => cdp(method, params),
          (err) =>
            err instanceof ProfileWideCdpBlockedError &&
            err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED" &&
            err.category === "extension_target",
        );
      }

      // Attaching to regular page target and built-in Chromium PDF viewer target works normally.
      const attached = await cdp("Target.attachToTarget", {
        targetId: "t1",
        flatten: true,
      });
      assert.equal(attached.sessionId, "s-page");
      const attachedPdf = await cdp("Target.attachToTarget", {
        targetId: "pdf-frame",
        flatten: true,
      });
      assert.equal(attachedPdf.sessionId, "s-page");

      // TaskSpace.cdp and Page.cdp also filter third-party chrome-extension:// targets by default.
      const services = makeServices({
        onCdp: (method) =>
          method === "Target.getTargets" ? { targetInfos: sampleTargets } : {},
      });
      const task = createTaskSpaceHandle(
        { id: 10, name: "ext-filter", ownership: "agent" },
        services,
      );
      const page = task.page("p1");
      assert.deepEqual((await task.cdp("Target.getTargets")).targetInfos, [
        sampleTargets[0],
        sampleTargets[1],
      ]);
      assert.equal(
        (await task.cdp("Target.getTargets", {}, { allowProfileWide: true }))
          .targetInfos.length,
        4,
      );
      assert.deepEqual((await page.cdp("Target.getTargets")).targetInfos, [
        sampleTargets[0],
        sampleTargets[1],
      ]);
      assert.equal(
        (await page.cdp("Target.getTargets", {}, { allowProfileWide: true }))
          .targetInfos.length,
        4,
      );
    },
    {
      onRequest(req) {
        if (req.method === "Target.getTargets") {
          return { result: { targetInfos: sampleTargets } };
        }
        if (req.method === "Target.attachToTarget") {
          return { result: { sessionId: "s-page" } };
        }
        return { result: {} };
      },
    },
  );
});

test("#848 method-prefixed Runtime.evaluate Internal error still converts to EGO_PAGE_EVALUATION_TIMED_OUT", async () => {
  let clock = 1_000;
  const services = makeServices({
    onCdp(method) {
      if (method === "Runtime.evaluate") {
        clock += 1_500;
        throw Object.assign(new Error("Runtime.evaluate: Internal error"), {
          code: -32603,
          method: "Runtime.evaluate",
        });
      }
      return {};
    },
  });
  services.now = () => clock;
  const task = createTaskSpaceHandle(
    { id: 11, name: "eval-timeout", ownership: "agent" },
    services,
  );
  const page = task.page("p1");
  await assert.rejects(
    () => page.evaluate(() => 1, undefined, { timeout: 1_500 }),
    (err) =>
      err.code === "EGO_PAGE_EVALUATION_TIMED_OUT" &&
      err.executionStopped === true,
  );
});
