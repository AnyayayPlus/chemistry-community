import { useEffect, useRef, useState } from "react";
import { loginLabel, type Snapshot } from "@seeridia/authority";
import { useAuth } from "@seeridia/authority-react";
import "@seeridia/authority/style.css";
import "@seeridia/authority/brand/button.css";
import { Button } from "@/components/ui/button";

const notices: Partial<Record<Snapshot["phase"], string>> = {
  idle: "",
  denied: "当前账号没有访问权限，请换用有权限的账号。",
  unconfirmed: "无法确认本次登录的账号，请重新登录。",
  blocked: "暂时无法打开登录表单，请稍后重试。",
};

function ReviewReference({ reference }: { reference: string }) {
  const code = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState(
    "账号已登记，尚未获得管理权限。请把核验编号交给管理员。",
  );

  const copyReference = async () => {
    const element = code.current;
    if (!element) return;
    try {
      await navigator.clipboard.writeText(reference);
      if (code.current === element) setFeedback("已复制核验编号，请交给管理员。");
    } catch {
      if (code.current !== element) return;
      element.focus();
      window.getSelection()?.selectAllChildren(element);
      setFeedback("请手动复制下方编号，交给管理员。");
    }
  };

  return (
    <>
      <p role="status" className="text-muted-foreground">
        {feedback}
      </p>
      <code
        ref={code}
        tabIndex={0}
        aria-label="核验编号"
        className="min-w-0 rounded-lg bg-[#1e53b0]/7 p-3 text-[13px] select-all"
      >
        {reference}
      </code>
      <Button type="button" variant="outline" className="min-h-11" onClick={copyReference}>
        复制核验编号
      </Button>
    </>
  );
}

export function CommunityLogin({ phase, reference }: Pick<Snapshot, "phase" | "reference">) {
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
      {phase === "review" && reference ? (
        <ReviewReference key={reference} reference={reference} />
      ) : (
        <div className="flex items-center justify-between gap-3" hidden={phase === "idle"}>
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
        {phase === "review" ? "核验后重新登录" : "使用 SEER 登录"}
      </button>
    </div>
  );
}
