import { useEffect, useRef } from "react";
import { loginLabel, type Phase } from "@seeridia/authority";
import { useAuth } from "@seeridia/authority-react";
import "@seeridia/authority/style.css";
import "@seeridia/authority/brand/button.css";
import { Button } from "@/components/ui/button";

const notices: Partial<Record<Phase, string>> = {
  denied: "登录未完成。请重试或切换账号。",
  unconfirmed: "无法确认本次登录的账号，请重新登录。",
  blocked: "暂时无法打开登录表单，请稍后重试。",
};

export function CommunityLogin({ phase }: { phase: Phase }) {
  const auth = useAuth();
  const container = useRef<HTMLDivElement>(null);
  const waiting = phase === "waiting";
  const busy =
    waiting ||
    ["checking", "cancelling", "signed-in", "signing-out", "redirecting"].includes(phase);

  useEffect(() => {
    if (!waiting) return;
    const cancel = () => void auth.cancel();
    window.addEventListener("pagehide", cancel);
    return () => window.removeEventListener("pagehide", cancel);
  }, [auth, waiting]);

  const start = () => {
    if (!container.current) return;
    auth.signIn({ mode: "embedded", container: container.current, fallback: false, returnTo: "/" });
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-3 text-center text-sm wrap-anywhere"
      data-phase={phase}
    >
      {phase !== "idle" && (
        <div className="flex items-center justify-between gap-3">
          <p role="status" className="text-left text-muted-foreground">
            {notices[phase] ?? loginLabel({ phase }, "zh-CN")}
          </p>
          {waiting && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => void auth.cancel()}
            >
              取消登录
            </Button>
          )}
        </div>
      )}
      <div ref={container} className="min-w-0 empty:hidden max-sm:-mx-(--card-spacing)" />
      <button type="button" className="seer-button" hidden={busy} onClick={start}>
        使用 SEER 登录
      </button>
    </div>
  );
}
