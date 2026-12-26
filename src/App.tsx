import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { BrowserAuth, Phase, Snapshot } from "@seeridia/authority";
import { AuthProvider, useAuth, useSession } from "@seeridia/authority-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Users,
  Heart,
  MessageSquare,
  Plus,
  Pencil,
  Trash2,
  LogOut,
  Download,
  FlaskConical,
} from "lucide-react";

type Category = "members" | "feedbackers" | "appreciators";
type Entry = {
  id?: number;
  category: Category;
  position: number;
  name: string;
  email: string | null;
  amount_cents: number | null;
  currency: string | null;
  date: string | null;
  message: string | null;
  avatar: string | null;
  title: string | null;
  links: { icon: string; link: string }[];
  visible: boolean;
};
const labels: Record<Category, string> = {
  members: "共建者",
  feedbackers: "反馈者",
  appreciators: "赞助者",
};
const fresh = (category: Category, position: number): Entry => ({
  category,
  position,
  name: "",
  email: "",
  amount_cents: category === "appreciators" ? 0 : null,
  currency: category === "appreciators" ? "CNY" : null,
  date: "",
  message: "",
  avatar: "",
  title: "",
  links: [],
  visible: true,
});
const loginButton =
  "seer-embed-button min-h-[46px] gap-2 rounded-lg bg-[#1e53b0] text-sm font-semibold text-white hover:bg-[#1b4a9d] " +
  "before:size-[23px] before:bg-current before:mask-contain before:mask-center before:mask-no-repeat " +
  "before:mask-[url('data:image/svg+xml,%3Csvg%20viewBox=%220%200%2032%2032%22%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3Cpath%20fill=%22none%22%20stroke=%22black%22%20stroke-width=%222%22%20d=%22M14%2013C3%20-1%2023%20-2%2017%2012C29%200%2033%2017%2020%2016C36%2021%2023%2032%2018%2020C19%2036%202%2029%2013%2019C-2%2024%201%207%2014%2013Z%22/%3E%3C/svg%3E')]";

type LoginOptions = {
  sso: boolean;
  sdk?: boolean;
  legacy: boolean;
  enrollOnly?: boolean;
};

class SessionExpired extends Error {}

async function api(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const r = await fetch(path, {
    credentials: "same-origin",
    mode: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...options,
    headers,
  });
  if ((r.status === 401 || r.status === 403) && path !== "/api/login")
    throw new SessionExpired("管理会话已失效或没有访问权限，请重新登录。");
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || "请求失败");
  return body;
}

async function readEntries(signal: AbortSignal): Promise<Entry[]> {
  const entries = await api("/api/entries", { signal });
  if (!Array.isArray(entries)) throw new Error("暂时无法读取名单，请稍后重试。");
  return entries;
}

const messages: Record<Phase, string> = {
  idle: "",
  waiting: "请在打开的 SEER 窗口中完成登录。",
  checking: "正在确认登录状态…",
  "signed-in": "正在核验管理权限…",
  redirecting: "正在打开 SEER…",
  cancelling: "正在取消登录…",
  cancelled: "已取消登录。",
  blocked: "未能打开登录窗口。可以在当前页继续。",
  expired: "登录已过期，请重新登录。",
  denied: "当前账号没有访问权限，请换用有权限的账号。",
  unavailable: "暂时无法连接登录服务，请稍后重试。",
  unconfirmed: "尚未确认会话状态，请重新核对。",
  review: "请把下方核验编号交给管理员，核验后重新登录。",
  "signing-out": "正在退出…",
};

function CommunityLogin({ phase, reference }: Pick<Snapshot, "phase" | "reference">) {
  const auth = useAuth();
  const code = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState("");
  const copyReference = async () => {
    const element = code.current;
    if (!element || !reference) return;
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
  const popup = () => auth.signIn({ mode: "popup", fallback: false });
  const redirect = () => auth.signIn({ mode: "redirect" });
  const busy = ["checking", "cancelling", "signed-in", "redirecting", "signing-out"].includes(
    phase,
  );
  const actions = {
    waiting: { label: "取消登录", run: () => auth.cancel() },
    blocked: { label: "在当前页继续", run: redirect },
    review: { label: "复制核验编号", run: copyReference },
    unconfirmed: { label: "重新确认登录状态", run: () => auth.getSession() },
  };
  const primary =
    phase === "waiting" || phase === "blocked" || phase === "review" || phase === "unconfirmed"
      ? actions[phase]
      : { label: busy ? messages[phase] : "使用 SEER 登录", run: popup };

  return (
    <div
      className="seer-embed flex min-w-0 flex-col gap-3 text-center text-sm wrap-anywhere"
      data-phase={phase}
    >
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="text-muted-foreground empty:hidden"
      >
        {phase === "review" && feedback ? feedback : messages[phase]}
      </p>
      {phase === "review" && (
        <code
          ref={code}
          tabIndex={0}
          className="min-w-0 rounded-lg bg-[#1e53b0]/7 p-2.5 text-[13px] select-all"
        >
          {reference}
        </code>
      )}
      <Button
        type="button"
        className={
          phase === "review"
            ? "seer-embed-button min-h-[46px] bg-[#1e53b0] text-white"
            : loginButton
        }
        disabled={busy}
        onClick={primary.run}
      >
        {primary.label}
      </Button>
      {!busy && phase !== "waiting" && (
        <Button
          type="button"
          variant="link"
          className="seer-embed-link self-center text-[13px] text-muted-foreground"
          onClick={phase === "blocked" || phase === "review" ? popup : redirect}
        >
          {phase === "review"
            ? "核验后重新登录"
            : phase === "blocked"
              ? "重新打开窗口"
              : "在当前页登录"}
        </Button>
      )}
    </div>
  );
}

export default function App() {
  const [options, setOptions] = useState<LoginOptions | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api("/api/admin/login-options", { signal }).then(
      (data) => {
        if (!signal.aborted) setOptions(data);
      },
      () => {
        if (!signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, []);

  if (failed || (options && !options.sso && !options.legacy))
    return (
      <div className="min-h-screen grid place-content-center gap-3 text-muted-foreground">
        暂时无法读取登录配置
        <Button variant="outline" onClick={() => window.location.reload()}>
          重试
        </Button>
      </div>
    );
  if (!options) return <Loading />;
  if (options.sso === true && options.sdk === true)
    return (
      <AuthProvider basePath="/api/admin/oidc">
        <SdkAdmin loginOptions={options} />
      </AuthProvider>
    );
  return <Admin loginOptions={options} />;
}

function Loading() {
  return (
    <div className="min-h-screen grid place-items-center text-muted-foreground">正在加载…</div>
  );
}

function SdkAdmin({ loginOptions }: { loginOptions: LoginOptions }) {
  const auth = useAuth();
  const session = useSession();
  useEffect(() => {
    // useSession refreshes idle sessions on visibility changes, but popup success stays signed-in.
    const refresh = () => {
      if (document.visibilityState === "visible" && auth.getSnapshot().phase === "signed-in")
        void auth.getSession();
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [auth]);

  const account =
    session.status === "authenticated" &&
    (session.phase === "idle" || session.phase === "signed-in")
      ? session.user.id
      : undefined;
  // Keep the editor mounted only across a temporary outage. Another account gets a fresh view.
  const interrupted = session.status === "unavailable" && session.phase === "unavailable";
  const [lastAccount, setLastAccount] = useState(account);
  if (!interrupted && account !== lastAccount) setLastAccount(account);
  const owner = interrupted ? lastAccount : account;
  if (owner)
    return <Admin key={owner} loginOptions={loginOptions} auth={auth} interrupted={interrupted} />;
  if (session.status === "loading" && session.phase === "idle") return <Loading />;
  return (
    <LoginCard loginOptions={loginOptions}>
      <CommunityLogin key={session.phase} phase={session.phase} reference={session.reference} />
    </LoginCard>
  );
}

function LoginCard({
  loginOptions,
  children,
}: {
  loginOptions: LoginOptions;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen grid place-items-center bg-muted/40 p-6">
      <Card className="w-full min-w-0 max-w-sm sm:[--card-spacing:--spacing(6)]">
        {loginOptions.sso ? (
          <CardHeader className="gap-2">
            <div className="mb-3 flex items-center gap-2 text-sm font-medium">
              <FlaskConical className="size-4" aria-hidden="true" />
              Chemistry Note
              <span className="font-normal text-muted-foreground">/ Community</span>
            </div>
            <CardTitle>
              <h1 className="text-xl font-semibold">社区名单管理</h1>
            </CardTitle>
            <CardDescription>
              {loginOptions.enrollOnly
                ? "当前仅登记账号。登录后可获取核验编号，暂不能管理名单。"
                : "请使用已获管理员权限的 SEER 账号登录。"}
            </CardDescription>
          </CardHeader>
        ) : (
          <CardHeader>
            <CardTitle>Community 管理后台</CardTitle>
            <CardDescription>登录后管理化学笔记的共建与支持名单。</CardDescription>
          </CardHeader>
        )}
        <CardContent className="flex flex-col gap-3">{children}</CardContent>
      </Card>
    </div>
  );
}

function Admin({
  loginOptions,
  auth,
  interrupted = false,
}: {
  loginOptions: LoginOptions;
  auth?: BrowserAuth;
  interrupted?: boolean;
}) {
  const [loading, setLoading] = useState(true),
    [password, setPassword] = useState(""),
    [error, setError] = useState("");
  const [rows, setRows] = useState<Entry[] | null>(null),
    [category, setCategory] = useState<Category>("appreciators"),
    [query, setQuery] = useState(""),
    [editing, setEditing] = useState<Entry | null>(null),
    [linksText, setLinksText] = useState("");
  const requests = useRef(new AbortController());
  const clearSession = useCallback(() => {
    requests.current.abort();
    requests.current = new AbortController();
    setLoading(false);
    setRows(null);
    setEditing(null);
    setLinksText("");
    setQuery("");
    setPassword("");
    setError("");
  }, []);
  const failure = useCallback(
    (err: unknown, signal: AbortSignal) => {
      if (signal.aborted) return;
      if (err instanceof SessionExpired) clearSession();
      else setError(err instanceof Error ? err.message : "操作失败，请重试");
    },
    [clearSession],
  );
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await readEntries(signal);
        if (signal.aborted) return;
        setRows(data);
        setError("");
      } catch (err) {
        failure(err, signal);
      }
    },
    [failure],
  );
  if (interrupted && !loading) {
    setRows(null);
    setLoading(true);
  }
  useEffect(() => {
    if (interrupted) return;
    requests.current = new AbortController();
    const { signal } = requests.current;
    void load(signal).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => requests.current.abort();
  }, [load, interrupted]);

  const login = async (e: FormEvent) => {
    e.preventDefault();
    const { signal } = requests.current;
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ password }), signal });
      setPassword("");
      await load(signal);
    } catch (err) {
      failure(err, signal);
    }
  };
  const logout = async () => {
    clearSession();
    if (auth) {
      await auth.signOut();
      return;
    }
    setLoading(true);
    try {
      await api("/api/logout", { method: "POST" });
    } catch {
      setError("暂时无法确认退出结果，请刷新页面核对。");
    } finally {
      setLoading(false);
    }
  };
  const edit = (row: Entry) => {
    setEditing({ ...row });
    setLinksText(row.links.map((l) => `${l.icon} ${l.link}`).join("\n"));
    setError("");
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const { signal } = requests.current;
    try {
      const links = linksText
        .split("\n")
        .filter((x) => x.trim())
        .map((line) => {
          const [icon, link] = line.trim().split(/\s+/);
          return { icon, link };
        });
      await api(editing.id ? `/api/entries/${editing.id}` : "/api/entries", {
        signal,
        method: editing.id ? "PUT" : "POST",
        body: JSON.stringify({ ...editing, links }),
      });
      if (signal.aborted) return;
      setEditing(null);
      await load(signal);
    } catch (err) {
      failure(err, signal);
    }
  };
  const remove = async (row: Entry) => {
    if (!window.confirm(`确定删除「${row.name}」？`)) return;
    const { signal } = requests.current;
    try {
      await api(`/api/entries/${row.id}`, { method: "DELETE", signal });
      await load(signal);
    } catch (err) {
      failure(err, signal);
    }
  };
  const exportData = async () => {
    let latest: Entry[];
    const { signal } = requests.current;
    try {
      latest = await readEntries(signal);
      if (signal.aborted) return;
    } catch (err) {
      failure(err, signal);
      return;
    }
    const blob = new Blob([JSON.stringify(latest, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "community-export.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const field = (key: keyof Entry, value: string | number | boolean) =>
    setEditing((prev) => (prev ? { ...prev, [key]: value } : null));
  if (auth && (interrupted || (!rows && !loading && error && editing))) {
    const retry = async () => {
      const { signal } = requests.current;
      const account = auth.getSnapshot().user?.id;
      const session = await auth.getSession();
      // Resuming a suspended session already triggers load. Retry a failed list read separately.
      if (!interrupted && account && session.user?.id === account && !signal.aborted)
        await load(signal);
    };
    return (
      <LoginCard loginOptions={loginOptions}>
        <div data-phase="unavailable" className="seer-embed flex flex-col gap-3">
          <p role="status" className="text-sm text-muted-foreground">
            暂时无法复核管理权限，已暂停操作。{editing && "草稿暂存于本页，请勿刷新。"}
          </p>
          <Button type="button" onClick={retry}>
            重新确认登录状态
          </Button>
          <Button type="button" variant="ghost" onClick={logout}>
            退出
          </Button>
        </div>
      </LoginCard>
    );
  }
  if (loading) return <Loading />;
  if (!rows)
    return (
      <LoginCard loginOptions={loginOptions}>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {auth ? (
          <CommunityLogin phase={error ? "unavailable" : "denied"} />
        ) : loginOptions.sso ? (
          <form method="post" action="/api/admin/login">
            <Button type="submit" className={loginButton + " w-full"}>
              使用 SEER 登录
            </Button>
          </form>
        ) : (
          <form onSubmit={login}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="password">管理员恢复密码</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </Field>
              <Button type="submit">登录</Button>
            </FieldGroup>
          </form>
        )}
      </LoginCard>
    );
  const filtered = rows.filter(
    (r) =>
      r.category === category && r.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );
  return (
    <div className="min-h-screen bg-muted/30">
      <header className="border-b bg-background">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div>
            <div className="font-semibold">
              Chemistry Note <span className="text-muted-foreground">/ Community</span>
            </div>
            <p className="text-sm text-muted-foreground">名单管理</p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={exportData}>
              <Download data-icon="inline-start" />
              导出数据
            </Button>
            <Button variant="ghost" onClick={logout}>
              <LogOut data-icon="inline-start" />
              退出
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto flex max-w-7xl flex-col gap-6 px-6 py-10">
        <div>
          <p className="text-sm font-medium text-muted-foreground">COMMUNITY MANAGEMENT</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">共建与支持</h1>
          <p className="mt-2 text-muted-foreground">管理每一份贡献、反馈和支持。</p>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {(["members", "feedbackers", "appreciators"] as Category[]).map((c, i) => {
            const Icon = [Users, MessageSquare, Heart][i];
            return (
              <Card key={c}>
                <CardHeader>
                  <CardDescription className="flex items-center gap-2">
                    <Icon className="size-4" />
                    {labels[c]}
                  </CardDescription>
                  <CardTitle className="text-3xl">
                    {rows.filter((r) => r.category === c).length}
                  </CardTitle>
                </CardHeader>
              </Card>
            );
          })}
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {editing ? (
          <Card>
            <CardHeader>
              <CardTitle>
                {editing.id ? "编辑" : "新增"}
                {labels[editing.category]}
              </CardTitle>
              <CardDescription>保存后，公开接口会立即反映更改。</CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={save}>
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor="name">名称</FieldLabel>
                    <Input
                      id="name"
                      value={editing.name}
                      onChange={(e) => field("name", e.target.value)}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="order">排序（数字越小越靠前）</FieldLabel>
                    <Input
                      id="order"
                      type="number"
                      min="0"
                      value={editing.position}
                      onChange={(e) => field("position", Number(e.target.value))}
                    />
                  </Field>
                  {editing.category !== "members" && (
                    <Field>
                      <FieldLabel htmlFor="email">邮箱（仅管理端可见）</FieldLabel>
                      <Input
                        id="email"
                        type="email"
                        value={editing.email || ""}
                        onChange={(e) => field("email", e.target.value)}
                      />
                    </Field>
                  )}
                  {editing.category === "appreciators" && (
                    <>
                      <Field>
                        <FieldLabel htmlFor="amount">金额（元）</FieldLabel>
                        <Input
                          id="amount"
                          type="number"
                          step="0.01"
                          min="0"
                          value={(editing.amount_cents || 0) / 100}
                          onChange={(e) =>
                            field("amount_cents", Math.round(Number(e.target.value) * 100))
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="date">日期</FieldLabel>
                        <Input
                          id="date"
                          type="date"
                          value={editing.date || ""}
                          onChange={(e) => field("date", e.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="message">留言</FieldLabel>
                        <Textarea
                          id="message"
                          value={editing.message || ""}
                          onChange={(e) => field("message", e.target.value)}
                        />
                      </Field>
                    </>
                  )}
                  {editing.category === "members" && (
                    <>
                      <Field>
                        <FieldLabel htmlFor="avatar">头像路径或 HTTPS 地址</FieldLabel>
                        <Input
                          id="avatar"
                          value={editing.avatar || ""}
                          onChange={(e) => field("avatar", e.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="title">身份</FieldLabel>
                        <Input
                          id="title"
                          value={editing.title || ""}
                          onChange={(e) => field("title", e.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="links">社交链接（每行：图标 HTTPS地址）</FieldLabel>
                        <Textarea
                          id="links"
                          value={linksText}
                          onChange={(e) => setLinksText(e.target.value)}
                        />
                      </Field>
                    </>
                  )}
                  <Field orientation="horizontal">
                    <input
                      id="visible"
                      type="checkbox"
                      checked={editing.visible}
                      onChange={(e) => field("visible", e.target.checked)}
                    />
                    <FieldLabel htmlFor="visible">在公开名单中显示</FieldLabel>
                  </Field>
                  <div className="flex gap-2">
                    <Button type="submit">保存</Button>
                    <Button type="button" variant="outline" onClick={() => setEditing(null)}>
                      取消
                    </Button>
                  </div>
                </FieldGroup>
              </form>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <CardTitle>名单记录</CardTitle>
                  <CardDescription>维护显示在网站上的社区名单。</CardDescription>
                </div>
                <Button
                  onClick={() =>
                    edit(
                      fresh(
                        category,
                        Math.max(
                          -1,
                          ...rows.filter((r) => r.category === category).map((r) => r.position),
                        ) + 1,
                      ),
                    )
                  }
                >
                  <Plus data-icon="inline-start" />
                  添加{labels[category]}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap justify-between gap-4">
                <Tabs value={category} onValueChange={(v) => setCategory(v as Category)}>
                  <TabsList>
                    {(["appreciators", "members", "feedbackers"] as Category[]).map((c) => (
                      <TabsTrigger key={c} value={c}>
                        {labels[c]}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                <Input
                  className="max-w-xs"
                  placeholder="搜索名称"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>名称</TableHead>
                      <TableHead>详情</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="font-medium">{row.name}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {row.category === "appreciators"
                            ? `${((row.amount_cents || 0) / 100).toFixed(2)} CNY · ${row.date || "未填日期"}`
                            : row.category === "members"
                              ? row.title || "—"
                              : row.email || "—"}
                        </TableCell>
                        <TableCell>
                          <Badge variant={row.visible ? "default" : "secondary"}>
                            {row.visible ? "公开" : "隐藏"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`编辑 ${row.name}`}
                            onClick={() => edit(row)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`删除 ${row.name}`}
                            onClick={() => void remove(row)}
                          >
                            <Trash2 />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {filtered.length === 0 && (
                  <p className="py-10 text-center text-muted-foreground">没有找到记录</p>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}
