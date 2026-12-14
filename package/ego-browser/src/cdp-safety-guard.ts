import { AsyncLocalStorage } from "node:async_hooks";

export type ProfileWideCdpCategory =
  | "clear_cookies"
  | "clear_cache"
  | "read_all_cookies"
  | "clear_storage"
  | "extension_target"
  | "unverified_tunnel";

export type CdpSafetyOptions = {
  allowProfileWide?: boolean;
};

export type ProfileWideCdpClassification = {
  category: ProfileWideCdpCategory;
  reason: string;
  remedy: string;
};

export class ProfileWideCdpBlockedError extends Error {
  readonly code = "EGO_PROFILE_WIDE_CDP_BLOCKED";
  readonly method: string;
  readonly scope = "profile";
  readonly category: ProfileWideCdpCategory;
  readonly remedy: string;

  constructor(method: string, classification: ProfileWideCdpClassification) {
    super(
      `Blocked profile-wide CDP command ${method}: ${classification.reason} ${classification.remedy} If the user explicitly approved a profile-wide operation, pass { allowProfileWide: true } to page.cdp()/task.cdp().`,
    );
    this.name = "ProfileWideCdpBlockedError";
    this.method = method;
    this.category = classification.category;
    this.remedy = classification.remedy;
  }
}

type ProfileWideAllowance = {
  payload: string;
  consumed: boolean;
};

const profileWideAllowance = new AsyncLocalStorage<ProfileWideAllowance>();
const RAW_SEND_GUARDED = Symbol.for("egoBrowser.rawSendCdpGuarded");
const knownExtensionTargetIds = new Set<string>();

// Chromium's built-in PDF viewer component extension (kPdfExtensionId).
// Regular pages rendering PDFs embed it as an OOPIF target and require
// standard SDK attachment for snapshot(), click(), and download().
const CHROMIUM_PDF_VIEWER_ORIGIN =
  "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";

export function isExtensionTargetUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  const normalized = url.trim().toLowerCase();
  if (!normalized.startsWith("chrome-extension://")) return false;
  if (
    normalized === CHROMIUM_PDF_VIEWER_ORIGIN ||
    normalized.startsWith(`${CHROMIUM_PDF_VIEWER_ORIGIN}/`)
  ) {
    return false;
  }
  return true;
}

export function registerKnownTargetInfo(info: unknown): void {
  if (!info || typeof info !== "object") return;
  const record = info as { targetId?: unknown; url?: unknown };
  if (typeof record.targetId !== "string" || record.targetId.length === 0) {
    return;
  }
  if (isExtensionTargetUrl(record.url)) {
    knownExtensionTargetIds.add(record.targetId);
  } else if (typeof record.url === "string") {
    knownExtensionTargetIds.delete(record.targetId);
  }
}

export function forgetKnownTargetId(targetId: unknown): void {
  if (typeof targetId === "string" && targetId.length > 0) {
    knownExtensionTargetIds.delete(targetId);
  }
}

export function resetKnownExtensionTargetsForTest(): void {
  knownExtensionTargetIds.clear();
}

export function filterExtensionTargetsFromResult<T>(
  method: string,
  result: T,
  options?: CdpSafetyOptions,
): T {
  if (
    method !== "Target.getTargets" ||
    !result ||
    typeof result !== "object" ||
    !Array.isArray((result as { targetInfos?: unknown[] }).targetInfos)
  ) {
    return result;
  }
  const targetInfos = (result as unknown as { targetInfos: unknown[] })
    .targetInfos;
  for (const item of targetInfos) {
    registerKnownTargetInfo(item);
  }
  if (options?.allowProfileWide === true) return result;
  return {
    ...(result as Record<string, unknown>),
    targetInfos: targetInfos.filter(
      (item) =>
        !item ||
        typeof item !== "object" ||
        !isExtensionTargetUrl((item as { url?: unknown }).url),
    ),
  } as T;
}

function hasNonEmptyUrlsParam(
  params: Record<string, unknown> | undefined,
): boolean {
  const urls = params?.urls;
  return (
    Array.isArray(urls) &&
    urls.length > 0 &&
    urls.every((url) => typeof url === "string" && url.trim().length > 0)
  );
}

function isValidConcreteOrigin(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "*") return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.origin === "null") return false;
  if (parsed.hostname.length === 0 || parsed.hostname.includes("*")) {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return false;
  }
  return trimmed === parsed.origin || trimmed === `${parsed.origin}/`;
}

/**
 * Classify CDP commands whose side effects or credential access span the entire
 * shared browser profile instead of staying scoped to one site or page.
 */
export function classifyProfileWideCdp(
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
  depth = 0,
): ProfileWideCdpClassification | null {
  if (method === "Target.sendMessageToTarget") {
    if (depth >= 2) {
      return {
        category: "unverified_tunnel",
        reason:
          "nested Target.sendMessageToTarget tunnels deeper than 2 levels cannot be statically verified as site-scoped.",
        remedy:
          "Send the inner CDP command directly through page.cdp() or task.cdp() on the target session instead.",
      };
    }
    if (
      typeof params?.targetId === "string" &&
      knownExtensionTargetIds.has(params.targetId)
    ) {
      return {
        category: "extension_target",
        reason:
          "this targets an installed browser extension across the shared profile instead of a regular page.",
        remedy:
          "Drive regular TaskSpace pages instead, or pass { allowProfileWide: true } after explicit user approval.",
      };
    }
    if (typeof params?.message !== "string") {
      return {
        category: "unverified_tunnel",
        reason:
          "Target.sendMessageToTarget without a JSON string message cannot be verified as site-scoped.",
        remedy:
          "Pass a valid JSON CDP command string or send the command directly through page.cdp().",
      };
    }
    let parsedInner: unknown;
    try {
      parsedInner = JSON.parse(params.message);
    } catch {
      return {
        category: "unverified_tunnel",
        reason:
          "Target.sendMessageToTarget with an unparseable or method-less message cannot be verified as site-scoped.",
        remedy:
          "Pass a valid JSON CDP command object with a string method, or use page.cdp() directly.",
      };
    }
    const inner =
      parsedInner &&
      typeof parsedInner === "object" &&
      !Array.isArray(parsedInner)
        ? (parsedInner as {
            method?: unknown;
            params?: unknown;
            sessionId?: unknown;
          })
        : undefined;
    if (
      !inner ||
      typeof inner.method !== "string" ||
      inner.method.trim().length === 0
    ) {
      return {
        category: "unverified_tunnel",
        reason:
          "Target.sendMessageToTarget with an unparseable or method-less message cannot be verified as site-scoped.",
        remedy:
          "Pass a valid JSON CDP command object with a string method, or use page.cdp() directly.",
      };
    }
    const innerParams =
      inner.params &&
      typeof inner.params === "object" &&
      !Array.isArray(inner.params)
        ? (inner.params as Record<string, unknown>)
        : undefined;
    const innerSessionId =
      typeof inner.sessionId === "string" && inner.sessionId.length > 0
        ? inner.sessionId
        : typeof params.sessionId === "string" && params.sessionId.length > 0
          ? params.sessionId
          : undefined;
    const nested = classifyProfileWideCdp(
      inner.method,
      innerParams,
      innerSessionId,
      depth + 1,
    );
    if (nested) return nested;
  }
  switch (method) {
    case "Network.clearBrowserCookies":
    case "Storage.clearCookies":
      return {
        category: "clear_cookies",
        reason:
          "this clears cookies across the whole browser profile and logs the user out of other sites.",
        remedy:
          'Use Network.deleteCookies or Storage.clearDataForOrigin({ origin, storageTypes: "cookies" }) for a single site instead.',
      };
    case "Network.clearBrowserCache":
      return {
        category: "clear_cache",
        reason: "this clears HTTP cache across the whole browser profile.",
        remedy:
          'Use page.cdp("Page.reload", { ignoreCache: true }) or Storage.clearDataForOrigin({ origin, storageTypes: "cache_storage" }) for a single site instead.',
      };
    case "Network.getAllCookies":
    case "Storage.getCookies":
      return {
        category: "read_all_cookies",
        reason:
          "this reads cookies and credentials across every domain in the shared browser profile.",
        remedy:
          'Use Network.getCookies({ urls: ["https://site.example/"] }) scoped to the target site instead.',
      };
    case "Network.getCookies":
      if (!sessionId && !hasNonEmptyUrlsParam(params)) {
        return {
          category: "read_all_cookies",
          reason:
            "calling Network.getCookies without a Page session or non-empty params.urls can read cookies across the browser profile.",
          remedy:
            'Use page.cdp("Network.getCookies", ...) on the target Page or pass non-empty params.urls.',
        };
      }
      return null;
    case "Storage.clearDataForOrigin": {
      if (!isValidConcreteOrigin(params?.origin)) {
        return {
          category: "clear_storage",
          reason:
            "calling Storage.clearDataForOrigin without a specific origin spans all origins in the profile.",
          remedy:
            'Pass a concrete origin such as new URL(await page.url()).origin instead of empty or "*".',
        };
      }
      return null;
    }
    case "Target.attachToBrowserTarget":
      return {
        category: "extension_target",
        reason:
          "attaching to the browser target exposes extension targets across the shared profile.",
        remedy: "Use page.cdp() or task.cdp() on regular targets instead.",
      };
    case "Target.createTarget":
      if (isExtensionTargetUrl(params?.url)) {
        return {
          category: "extension_target",
          reason:
            "this opens a browser extension target across the shared profile instead of a regular page.",
          remedy:
            "Open regular HTTP(S) pages instead, or pass { allowProfileWide: true } after explicit user approval.",
        };
      }
      return null;
    case "Target.attachToTarget":
    case "Target.activateTarget":
    case "Target.closeTarget":
      if (
        typeof params?.targetId === "string" &&
        knownExtensionTargetIds.has(params.targetId)
      ) {
        return {
          category: "extension_target",
          reason:
            "this accesses an installed browser extension target across the shared profile.",
          remedy:
            "Operate regular TaskSpace pages instead, or pass { allowProfileWide: true } after explicit user approval.",
        };
      }
      return null;
    default:
      return null;
  }
}

export function assertCdpAllowed(
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
  options?: CdpSafetyOptions,
): void {
  if (options?.allowProfileWide === true) return;
  const classification = classifyProfileWideCdp(method, params, sessionId);
  if (classification) {
    throw new ProfileWideCdpBlockedError(method, classification);
  }
}

/**
 * Authorize a single native `sendCDPMessage(payload)` invocation for an exact
 * serialized CDP message string after explicit user approval. Consumed on first
 * matching send so re-entrant or unrelated sends inside the callback cannot reuse it.
 */
export function runWithProfileWideCdpAllowed<T>(
  payload: string,
  fn: () => T,
): T {
  return profileWideAllowance.run({ payload, consumed: false }, fn);
}

/**
 * Guard direct calls to native `ego.sendCDPMessage(payload)` so scripts cannot
 * bypass `page.cdp()` / `task.cdp()` / `cdp()` safety checks.
 */
export function wrapRawSendCDPMessage(
  egoRuntime: Record<string, unknown>,
): void {
  const original = egoRuntime.sendCDPMessage;
  if (typeof original !== "function") return;
  if ((original as unknown as Record<symbol, unknown>)[RAW_SEND_GUARDED])
    return;

  const guarded = function (this: unknown, ...args: unknown[]) {
    const payload = args[0];
    const allowance = profileWideAllowance.getStore();
    const allowedThisSend =
      typeof payload === "string" &&
      allowance !== undefined &&
      !allowance.consumed &&
      allowance.payload === payload;
    if (allowedThisSend) {
      allowance.consumed = true;
    }
    if (typeof payload === "string" && !allowedThisSend) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        parsed = undefined;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as { method?: unknown }).method === "string"
      ) {
        const message = parsed as {
          method: string;
          params?: unknown;
          sessionId?: unknown;
        };
        const params =
          message.params &&
          typeof message.params === "object" &&
          !Array.isArray(message.params)
            ? (message.params as Record<string, unknown>)
            : undefined;
        const sessionId =
          typeof message.sessionId === "string" && message.sessionId.length > 0
            ? message.sessionId
            : undefined;
        assertCdpAllowed(message.method, params, sessionId);
      }
    }
    return original.apply(this, args);
  };
  Object.defineProperty(guarded, RAW_SEND_GUARDED, {
    value: true,
    enumerable: false,
  });
  egoRuntime.sendCDPMessage = guarded;
}

/**
 * Bind `target.sendCDPMessage` to the guarded `egoRuntime.sendCDPMessage`
 * wrapper, replacing any pre-exposed host alias even when `egoRuntime.sendCDPMessage`
 * is non-enumerable. Throws if an existing `target.sendCDPMessage` alias cannot
 * be replaced because it is both non-configurable and read-only.
 */
export function installGuardedSendAlias(
  target: Record<string, unknown>,
  egoRuntime: Record<string, unknown>,
): void {
  const send = egoRuntime.sendCDPMessage;
  if (typeof send !== "function") return;
  const bound = (send as (...args: unknown[]) => unknown).bind(egoRuntime);
  const existingDesc = Object.getOwnPropertyDescriptor(
    target,
    "sendCDPMessage",
  );
  if (existingDesc && existingDesc.configurable === false) {
    if (existingDesc.writable) {
      target.sendCDPMessage = bound;
      return;
    }
    throw new Error(
      "Cannot install guarded sendCDPMessage alias: existing global sendCDPMessage is read-only and non-configurable",
    );
  }
  Object.defineProperty(target, "sendCDPMessage", {
    value: bound,
    writable: true,
    configurable: true,
    enumerable: existingDesc ? existingDesc.enumerable : false,
  });
}
