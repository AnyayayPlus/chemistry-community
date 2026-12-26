import { useCallback, useEffect, useRef, type RefObject } from "react";
import { loginLabel, type Phase } from "@seeridia/authority";
import { useAuth } from "@seeridia/authority-react";
import "@seeridia/authority/style.css";
import "@seeridia/authority/brand/button.css";

const notices: Partial<Record<Phase, string>> = {
  denied: "登录未完成。请重试或切换账号。",
  unconfirmed: "无法确认本次登录的账号，请重新登录。",
  blocked: "暂时无法打开登录表单，请稍后重试。",
};

export function CommunityLogin({
  phase,
  initialVisit,
}: {
  phase: Phase;
  initialVisit: RefObject<boolean>;
}) {
  const auth = useAuth();
  const container = useRef<HTMLDivElement>(null);
  const waiting = phase === "waiting";
  const busy =
    waiting ||
    ["checking", "cancelling", "signed-in", "signing-out", "redirecting"].includes(phase);

  const start = useCallback(() => {
    if (!container.current) return;
    auth.signIn({ mode: "embedded", container: container.current, fallback: false, returnTo: "/" });
  }, [auth]);

  useEffect(() => {
    if (!initialVisit.current) return;
    initialVisit.current = false;
    if (phase === "idle" && auth.getSnapshot().status === "anonymous") start();
  }, [auth, initialVisit, phase, start]);

  useEffect(() => {
    if (!waiting) return;
    const cancel = () => void auth.cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("pagehide", cancel);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("keydown", escape);
    };
  }, [auth, waiting]);

  return (
    <div
      className="flex w-full min-w-0 max-w-[400px] flex-col gap-3 text-center text-sm wrap-anywhere"
      data-phase={phase}
    >
      {phase !== "idle" && !waiting && (
        <p role="status" className="text-muted-foreground">
          {notices[phase] ?? loginLabel({ phase }, "zh-CN")}
        </p>
      )}
      <div ref={container} className="min-w-0 empty:hidden" />
      <button type="button" className="seer-button" hidden={busy} onClick={start}>
        使用 SEER 登录
      </button>
    </div>
  );
}
