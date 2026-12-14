import test from "node:test";
import assert from "node:assert/strict";

import { browserCdp, invalidateSession } from "../dist/src/browser-runtime.js";
import { cdp } from "../dist/src/cdp-eval.js";
import {
  ProfileWideCdpBlockedError,
  wrapRawSendCDPMessage,
} from "../dist/src/cdp-safety-guard.js";
import { installEgoSdk, runMain } from "../dist/src/index.js";
import { createTaskSpaceHandle } from "../dist/src/page-model.js";
import { PageRefRegistry } from "../dist/src/page-ref-registry.js";
import { resetRoundStatus } from "../dist/src/round-status.js";
import { setOverrides } from "../dist/src/state.js";

function withMockRuntime(fn, { onSend } = {}) {
  const previousEgo = globalThis.ego;
  const previousSend = Object.getOwnPropertyDescriptor(
    globalThis,
    "sendCDPMessage",
  );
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
      onSend?.({ req, payload, runtime });
      let result = {};
      if (req.method === "Target.attachToTarget") {
        result = { sessionId: "s1" };
      } else if (req.method === "Network.getCookies") {
        result = { cookies: [{ name: "sid", domain: "example.com" }] };
      } else if (req.method === "Network.getAllCookies") {
        result = { cookies: [{ name: "all", domain: "other.com" }] };
      }
      queueMicrotask(() =>
        runtime.onCDPMessage?.(JSON.stringify({ id: req.id, result })),
      );
    },
  };
  globalThis.ego = runtime;
  invalidateSession();
  return Promise.resolve()
    .then(() => fn({ runtime, sent }))
    .finally(() => {
      invalidateSession();
      if (previousEgo === undefined) delete globalThis.ego;
      else globalThis.ego = previousEgo;
      if (previousSend === undefined) {
        delete globalThis.sendCDPMessage;
      } else {
        Object.defineProperty(globalThis, "sendCDPMessage", previousSend);
      }
    });
}

function makeTaskAndPage(calls) {
  const ledger = {
    async read() {
      return {
        spaceId: 1,
        nextLabel: 2,
        usedLabels: ["p1"],
        releasedLabels: [],
        initialized: true,
        userControlPending: false,
        unmanagedTargets: {},
        retainedTargets: [],
        budgetTracked: true,
        pages: {
          p1: { targetId: "t1", openedBy: "agent", createdInTask: true },
        },
      };
    },
    async getPage() {
      return { label: "p1", targetId: "t1", openedBy: "agent" };
    },
    async setPageRefs() {},
  };
  const services = {
    ledger,
    pageRefs: new PageRefRegistry(),
    gate: {
      withSpace: (_id, op) => op({ spaceId: 1 }),
      withPage: (_page, op) =>
        op({ spaceId: 1, targetId: "t1", sessionId: "s1" }),
    },
    async createTab() {
      return "t2";
    },
    async listTabs() {
      return [{ targetId: "t1", url: "https://example.com/", active: true }];
    },
    async probeAgentControl() {
      return true;
    },
    async handOffTaskSpace() {},
    async completeTaskSpace() {},
    async closeTaskSpace() {},
    async cdp(method, params, sessionId, timeoutMs, safetyOptions) {
      calls.push({ method, params, sessionId, timeoutMs, safetyOptions });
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
    now: () => 1000,
    sleep: async () => {},
    platform: "darwin",
    pageBudget: 8,
  };
  const task = createTaskSpaceHandle(
    { id: 1, name: "test", ownership: "agent" },
    services,
  );
  return { task, page: task.page("p1") };
}

test("profile-wide cookie/cache/credential CDP commands and bad origins are blocked across all entry points", async () => {
  const blockedMethods = [
    ["Network.clearBrowserCookies", {}],
    ["Network.clearBrowserCache", {}],
    ["Storage.clearCookies", {}],
    ["Network.getAllCookies", {}],
    ["Storage.getCookies", {}],
    ["Storage.clearDataForOrigin", {}],
    ["Storage.clearDataForOrigin", { origin: "*" }],
    ["Storage.clearDataForOrigin", { origin: "   " }],
    ["Storage.clearDataForOrigin", { origin: "null" }],
    ["Storage.clearDataForOrigin", { origin: "about:blank" }],
    ["Storage.clearDataForOrigin", { origin: "file:///tmp/index.html" }],
    ["Storage.clearDataForOrigin", { origin: "not-a-url" }],
    ["Storage.clearDataForOrigin", { origin: "https://*.example.com" }],
    ["Storage.clearDataForOrigin", { origin: "https://example.com/app" }],
    ["Storage.clearDataForOrigin", { origin: "https://example.com?a=1" }],
    ["Storage.clearDataForOrigin", { origin: "https://example.com#top" }],
    ["Storage.clearDataForOrigin", { origin: "https://u:p@example.com" }],
  ];

  // 1. Page.cdp and TaskSpace.cdp
  const calls = [];
  const { task, page } = makeTaskAndPage(calls);
  for (const [method, params] of blockedMethods) {
    await assert.rejects(
      () => page.cdp(method, params),
      (err) =>
        err instanceof ProfileWideCdpBlockedError &&
        err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED" &&
        err.method === method,
    );
  }
  await assert.rejects(
    () => page.cdp("Network.clearBrowserCache", {}),
    (err) => {
      assert.match(err.message, /Page\.reload.*ignoreCache: true/);
      assert.doesNotMatch(err.message, /page\.reload\(/);
      return true;
    },
  );
  await assert.rejects(
    () => task.cdp("Network.getCookies", {}),
    (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
  );
  assert.equal(calls.length, 0);

  // 2. Helper cdp() with state.cdpOverride and browserCdp
  const overrideCalls = [];
  setOverrides({
    cdpOverride: async (method, params) => {
      overrideCalls.push({ method, params });
      return {};
    },
  });
  try {
    for (const [method, params] of blockedMethods) {
      await assert.rejects(
        () => cdp(method, params),
        (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
      );
    }
    await assert.rejects(
      () => cdp("Network.getCookies", {}, ""),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    await assert.rejects(
      () => browserCdp("Network.clearBrowserCookies", {}, "s1"),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    assert.equal(overrideCalls.length, 0);
  } finally {
    setOverrides({ cdpOverride: null });
  }

  // 3. Wrapped native ego.sendCDPMessage rejects unguarded & fake params.sessionId
  await withMockRuntime(async ({ runtime, sent }) => {
    wrapRawSendCDPMessage(runtime);
    for (const [method, params] of blockedMethods) {
      assert.throws(
        () =>
          runtime.sendCDPMessage(JSON.stringify({ id: 10, method, params })),
        (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
      );
    }
    assert.throws(
      () =>
        runtime.sendCDPMessage(
          JSON.stringify({ id: 11, method: "Network.getCookies", params: {} }),
        ),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    // params.sessionId on ordinary methods is ignored by CDP and must NOT bypass guard
    assert.throws(
      () =>
        runtime.sendCDPMessage(
          JSON.stringify({
            id: 12,
            method: "Network.getCookies",
            params: { sessionId: "s1" },
          }),
        ),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    assert.equal(sent.length, 0);

    // Top-level message.sessionId is valid
    runtime.sendCDPMessage(
      JSON.stringify({
        id: 13,
        method: "Network.getCookies",
        sessionId: "s1",
        params: {},
      }),
    );
    assert.equal(sent.length, 1);
  });

  // 4. Target.sendMessageToTarget fail-closed rules (blocked inner, >2 depth, non-string, malformed, missing method)
  const unverifiedTunnels = [
    {
      sessionId: "s1",
      message: JSON.stringify({
        id: 55,
        method: "Network.clearBrowserCookies",
      }),
    },
    {
      sessionId: "s1",
      message: JSON.stringify({
        id: 56,
        method: "Target.sendMessageToTarget",
        params: {
          sessionId: "s1",
          message: JSON.stringify({
            id: 57,
            method: "Target.sendMessageToTarget",
            params: {
              sessionId: "s2",
              message: JSON.stringify({ id: 58, method: "Runtime.evaluate" }),
            },
          }),
        },
      }),
    },
    { sessionId: "s1", message: { method: "Runtime.evaluate" } },
    { sessionId: "s1", message: "{not-json" },
    { sessionId: "s1", message: JSON.stringify({ id: 59 }) },
  ];
  for (const params of unverifiedTunnels) {
    await assert.rejects(
      () => cdp("Target.sendMessageToTarget", params),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
  }
  await withMockRuntime(async ({ runtime, sent }) => {
    wrapRawSendCDPMessage(runtime);
    assert.throws(
      () =>
        runtime.sendCDPMessage(
          JSON.stringify({
            id: 56,
            method: "Target.sendMessageToTarget",
            params: {
              sessionId: "s1",
              message: JSON.stringify({
                id: 57,
                method: "Network.getAllCookies",
              }),
            },
          }),
        ),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    assert.equal(sent.length, 0);
  });
});

test("installEgoSdk and standalone runMain wrap ego.sendCDPMessage and overwrite pre-existing global alias", async () => {
  // installEgoSdk overwrites existing global/target sendCDPMessage alias
  await withMockRuntime(async ({ runtime, sent }) => {
    const preExposedAlias = runtime.sendCDPMessage.bind(runtime);
    const target = { ego: runtime, sendCDPMessage: preExposedAlias };
    installEgoSdk(target, { cliLog() {} });

    assert.throws(
      () =>
        target.sendCDPMessage(
          JSON.stringify({ id: 1, method: "Network.clearBrowserCookies" }),
        ),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    assert.equal(sent.length, 0);
  });

  // installEgoSdk replaces non-enumerable ego.sendCDPMessage aliases and rejects read-only unreplaceable ones
  await withMockRuntime(async ({ runtime, sent }) => {
    const preExposedAlias = runtime.sendCDPMessage.bind(runtime);
    Object.defineProperty(runtime, "sendCDPMessage", {
      value: runtime.sendCDPMessage,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    const target = { ego: runtime, sendCDPMessage: preExposedAlias };
    installEgoSdk(target, { cliLog() {} });

    assert.throws(
      () =>
        target.sendCDPMessage(
          JSON.stringify({ id: 1, method: "Network.clearBrowserCookies" }),
        ),
      (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
    );
    assert.equal(sent.length, 0);

    const lockedTarget = { ego: runtime };
    Object.defineProperty(lockedTarget, "sendCDPMessage", {
      value: preExposedAlias,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    assert.throws(
      () => installEgoSdk(lockedTarget, { cliLog() {} }),
      /Cannot install guarded sendCDPMessage alias/,
    );
  });

  // Standalone CLI runMain() wraps globalThis.ego.sendCDPMessage AND overwrites globalThis.sendCDPMessage
  await withMockRuntime(async ({ runtime, sent }) => {
    globalThis.sendCDPMessage = runtime.sendCDPMessage.bind(runtime);
    let out = "";
    const stdout = {
      write(chunk) {
        out += chunk;
      },
    };
    await runMain({
      argv: [],
      stdout,
      stdinText: `
        let blockedRaw = false;
        let blockedAlias = false;
        try {
          ego.sendCDPMessage(JSON.stringify({ id: 1, method: "Network.clearBrowserCookies" }));
        } catch (err) {
          blockedRaw = err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED";
        }
        try {
          sendCDPMessage(JSON.stringify({ id: 2, method: "Network.getAllCookies" }));
        } catch (err) {
          blockedAlias = err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED";
        }
        console.log(JSON.stringify({ blockedRaw, blockedAlias }));
      `,
    });
    assert.deepEqual(JSON.parse(out.trim()), {
      blockedRaw: true,
      blockedAlias: true,
    });
    assert.equal(sent.length, 0);
  });
});

test("single-site alternatives and page-session Network.getCookies remain allowed across cdp(), browserCdp(), and page.cdp()", async () => {
  const calls = [];
  const { page } = makeTaskAndPage(calls);
  await page.cdp("Network.deleteCookies", {
    name: "sid",
    domain: "example.com",
    path: "/",
  });
  await page.cdp("Storage.clearDataForOrigin", {
    origin: "https://example.com",
    storageTypes: "cookies",
  });
  await page.cdp("Storage.clearDataForOrigin", {
    origin: "http://localhost:3000",
    storageTypes: "cookies",
  });
  await page.cdp("Network.getCookies", { urls: ["https://example.com/"] });
  await page.cdp("Network.getCookies", {});
  assert.deepEqual(
    calls
      .filter((c) => c.method !== "Target.activateTarget")
      .map((c) => c.method),
    [
      "Network.deleteCookies",
      "Storage.clearDataForOrigin",
      "Storage.clearDataForOrigin",
      "Network.getCookies",
      "Network.getCookies",
    ],
  );
  resetRoundStatus();

  await withMockRuntime(async ({ runtime, sent }) => {
    const target = { ego: runtime };
    installEgoSdk(target, { cliLog() {} });
    // Default page-session Network.getCookies works without passing sessionId
    const res1 = await cdp("Network.getCookies", {});
    assert.deepEqual(res1.cookies, [{ name: "sid", domain: "example.com" }]);
    const res2 = await browserCdp("Network.getCookies", {});
    assert.deepEqual(res2.result.cookies, [
      { name: "sid", domain: "example.com" },
    ]);
    await browserCdp("Network.getCookies", { urls: ["https://example.com/"] });
    assert.equal(
      sent.filter((m) => m.method === "Network.getCookies").length,
      3,
    );
  });
});

test("allowProfileWide: true is single-use per exact payload and cannot be re-entered or leaked", async () => {
  let nestedReplayBlocked = false;
  let nestedOtherBlocked = false;
  await withMockRuntime(
    async ({ runtime, sent }) => {
      const target = { ego: runtime };
      installEgoSdk(target, { cliLog() {} });

      const cookiesResult = await cdp("Network.getAllCookies", {}, undefined, {
        allowProfileWide: true,
      });
      assert.deepEqual(cookiesResult.cookies, [
        { name: "all", domain: "other.com" },
      ]);
      assert.equal(nestedReplayBlocked, true);
      assert.equal(nestedOtherBlocked, true);

      await browserCdp("Network.clearBrowserCookies", {}, "s1", 2000, {
        allowProfileWide: true,
      });
      assert.equal(
        sent.some((m) => m.method === "Network.clearBrowserCookies"),
        true,
      );

      // Next call without allowProfileWide must still be blocked
      await assert.rejects(
        () => cdp("Network.clearBrowserCookies", {}),
        (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
      );
      assert.throws(
        () =>
          runtime.sendCDPMessage(
            JSON.stringify({ id: 99, method: "Network.getAllCookies" }),
          ),
        (err) => err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED",
      );
    },
    {
      onSend({ req, payload, runtime }) {
        if (req.method === "Network.getAllCookies" && req.id !== 999) {
          try {
            runtime.sendCDPMessage(payload);
          } catch (err) {
            nestedReplayBlocked = err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED";
          }
          try {
            runtime.sendCDPMessage(
              JSON.stringify({
                id: 999,
                method: "Network.clearBrowserCookies",
              }),
            );
          } catch (err) {
            nestedOtherBlocked = err.code === "EGO_PROFILE_WIDE_CDP_BLOCKED";
          }
        }
      },
    },
  );
});

test("allowProfileWide: true sends at most once and never auto-retries on SESSION_LOST", async () => {
  const previousEgo = globalThis.ego;
  const previousSend = Object.getOwnPropertyDescriptor(
    globalThis,
    "sendCDPMessage",
  );
  const clearCalls = [];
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
      if (req.method === "Target.attachToTarget") {
        queueMicrotask(() =>
          runtime.onCDPMessage?.(
            JSON.stringify({ id: req.id, result: { sessionId: "s1" } }),
          ),
        );
        return;
      }
      if (req.method === "Network.clearBrowserCookies") {
        clearCalls.push(req);
        queueMicrotask(() =>
          runtime.onCDPMessage?.(
            JSON.stringify({
              id: req.id,
              error: { message: "Session with given id not found" },
            }),
          ),
        );
        return;
      }
      queueMicrotask(() =>
        runtime.onCDPMessage?.(JSON.stringify({ id: req.id, result: {} })),
      );
    },
  };
  globalThis.ego = runtime;
  invalidateSession();
  try {
    installEgoSdk({ ego: runtime }, { cliLog() {} });
    await assert.rejects(
      () =>
        cdp("Network.clearBrowserCookies", {}, undefined, {
          allowProfileWide: true,
        }),
      /Session with given id not found/,
    );
    assert.equal(clearCalls.length, 1);
  } finally {
    invalidateSession();
    if (previousEgo === undefined) delete globalThis.ego;
    else globalThis.ego = previousEgo;
    if (previousSend === undefined) {
      delete globalThis.sendCDPMessage;
    } else {
      Object.defineProperty(globalThis, "sendCDPMessage", previousSend);
    }
  }
});
