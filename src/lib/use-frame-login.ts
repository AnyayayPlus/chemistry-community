import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserAuth, Phase, Snapshot } from "@seeridia/authority";

type Attempt = {
  id: string;
  target: string;
  pickup?: AbortController;
  expected?: string;
};

function post(base: string, action: "complete" | "cancel", item: Attempt) {
  const timeout = AbortSignal.timeout(10_000);
  if (action === "cancel") item.pickup?.abort();
  return fetch(base + "/" + action, {
    method: "POST",
    body: new URLSearchParams({ attempt: item.id }),
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { Accept: "application/json" },
    keepalive: action === "cancel",
    signal:
      action === "complete" && item.pickup
        ? AbortSignal.any([timeout, item.pickup.signal])
        : timeout,
  });
}

// The published SDK owns session reads. Only the framed authorization is local.
export function useFrameLogin(auth: BrowserAuth) {
  const base = location.origin + auth.basePath;
  const current = useRef<Attempt | null>(null);
  const pendingRead = useRef<Promise<Snapshot> | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [result, setResult] = useState<{ phase: Phase; reference?: string } | null>(null);
  const [height, setHeight] = useState(340);

  function start() {
    if (current.current) return;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    // The browsing context name can be visible to the issuer. Keep it independent.
    const item = { id, target: "seer-" + crypto.randomUUID() };
    current.current = item;
    setHeight(340);
    setAttempt(item);
    setResult({ phase: "waiting" });
  }

  function finish(item: Attempt, phase?: Phase, reference?: string) {
    if (current.current !== item) return;
    current.current = null;
    setAttempt(null);
    setResult(phase ? { phase, reference } : null);
  }

  const cancel = useCallback(
    async (phase: Phase = "cancelled") => {
      const item = current.current;
      if (!item) return;
      current.current = null;
      setAttempt(null);
      setResult({ phase: "cancelling" });
      const response = await post(base, "cancel", item).catch(() => null);
      setResult({ phase: response?.ok ? phase : "unavailable" });
    },
    [base],
  );

  useEffect(() => {
    if (!attempt) return;
    const resize = (event: MessageEvent) => {
      if (
        !frame.current ||
        event.source !== frame.current.contentWindow ||
        event.origin !== "https://id-embed.seeridia.link"
      )
        return;
      const { type, height } = event.data ?? {};
      if (type === "seer.frame" && typeof height === "number" && height >= 180 && height <= 460)
        setHeight(height);
    };
    const leave = () => void cancel();
    const timer = setTimeout(() => void cancel("expired"), 180_000);
    window.addEventListener("message", resize);
    window.addEventListener("pagehide", leave);
    const launch = form.current;
    if (
      launch &&
      new URL(launch.action).origin === location.origin &&
      launch.target === attempt.target &&
      frame.current?.name === attempt.target &&
      frame.current.contentWindow
    )
      launch.submit();
    else void cancel("unavailable");
    return () => {
      clearTimeout(timer);
      window.removeEventListener("message", resize);
      window.removeEventListener("pagehide", leave);
      if (current.current === attempt) {
        current.current = null;
        void post(base, "cancel", attempt).catch(() => {});
      }
    };
  }, [attempt, base, cancel]);

  async function confirm() {
    const item = current.current;
    if (!item?.expected) return;
    setResult({ phase: "checking" });
    // The SDK coalesces concurrent reads. A cancelled attempt may still have
    // a request in flight, so let it settle before confirming a new pickup.
    if (pendingRead.current) await pendingRead.current;
    if (current.current !== item) return;
    pendingRead.current = auth.getSession();
    const session = await pendingRead.current;
    pendingRead.current = null;
    if (current.current !== item) return;
    if (session.status === "authenticated" && session.user.id === item.expected) finish(item);
    else setResult({ phase: "unconfirmed" });
  }

  async function loaded() {
    const item = current.current;
    if (!item || item.pickup) return;
    try {
      const page = frame.current?.contentWindow?.location;
      if (page?.origin !== location.origin) return;
      if (page.pathname !== auth.basePath + "/callback") {
        if (page.pathname === auth.basePath + "/frame") void cancel("unavailable");
        return;
      }
    } catch {
      // The identity center is cross-origin until it returns to our callback.
      return;
    }
    item.pickup = new AbortController();
    setResult({ phase: "checking" });
    try {
      const response = await post(base, "complete", item);
      if (!response.headers.get("content-type")?.includes("application/json")) throw Error();
      const data = await response.json();
      if (current.current !== item) return;
      if (
        response.status === 200 &&
        data?.status === "authenticated" &&
        typeof data.user?.id === "string" &&
        data.user.id
      ) {
        item.expected = data.user.id;
        await confirm();
      } else if (
        response.status === 403 &&
        data?.status === "review" &&
        typeof data.reference === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(data.reference)
      ) {
        finish(item, "review", data.reference);
      } else if (response.status === 403 && data?.error === "access_denied") finish(item, "denied");
      else if (data?.error === "attempt_expired") finish(item, "expired");
      else if (data?.error === "cancelled") finish(item, "cancelled");
      else finish(item, "unavailable");
    } catch {
      if (current.current === item) void cancel("unavailable");
    }
  }

  return {
    result,
    attempt,
    form,
    frame,
    height,
    action: base + "/frame",
    start,
    loaded,
    confirm,
    cancel,
  };
}
