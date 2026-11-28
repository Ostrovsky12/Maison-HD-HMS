/**
 * Кабінет покоївки: "мої завдання на сьогодні" для телефона.
 * Shows tasks assigned to me (open or finished today) and unassigned tasks
 * that can be taken. Start → checklist → Done; when the last cleaning task of
 * a room is done the room becomes clean and reception is notified (server).
 */
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { Sparkles, RefreshCw, LogOut, Play, CheckCircle2, Hand, ChevronDown, ChevronUp, Bell, BellOff, Gauge } from "lucide-react";
import { usePushNotifications } from "@/hooks/use-push-notifications";

const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "");
const API_ROOT = BASE.replace("/maison-hd", "");
const tok = () => localStorage.getItem("hms_token") || "";
const apiFetch = async (path: string, opts: RequestInit = {}) => {
  const r = await fetch(API_ROOT + path, {
    ...opts,
    headers: { Authorization: `Bearer ${tok()}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || data?.message || `HTTP ${r.status}`);
  return data;
};

type Task = {
  id: number; unitId: number; unitName: string; floor?: number | null; propertyName?: string;
  title: string; description?: string | null; taskType: string; status: string; priority: string;
  dueDate?: string | null; checklist?: { id: string; text: string; checked: boolean }[] | null;
  notes?: string | null; estimatedMinutes?: number | null; mine: boolean | null; endTime?: string | null;
};

const STATUS: Record<string, { label: string; badge: string }> = {
  pending: { label: "Очікує", badge: "bg-gray-100 text-gray-700" },
  in_progress: { label: "В роботі", badge: "bg-blue-100 text-blue-700" },
  completed: { label: "Виконано", badge: "bg-green-100 text-green-700" },
  verified: { label: "Перевірено", badge: "bg-emerald-100 text-emerald-700" },
};
const PRIORITY: Record<string, string> = { high: "border-l-red-500", medium: "border-l-amber-400", low: "border-l-gray-300" };

function TaskCard({ task, onAction, onToggle, busy }: {
  task: Task; busy: boolean;
  onAction: (task: Task, action: "claim" | "start" | "complete") => void;
  onToggle: (task: Task, itemId: string, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(task.status === "in_progress");
  const list = Array.isArray(task.checklist) ? task.checklist : [];
  const done = list.filter((i) => i.checked).length;
  const st = STATUS[task.status] ?? STATUS.pending;
  return (
    <div className={`bg-white rounded-xl border border-gray-200 border-l-4 ${PRIORITY[task.priority] ?? PRIORITY.medium} shadow-sm`}>
      <button className="w-full text-left px-4 py-3" onClick={() => setOpen((v) => !v)}>
        <div className="flex items-center justify-between gap-2">
          <div className="font-bold text-gray-900 text-base">{task.unitName}{task.floor != null ? ` · пов. ${task.floor}` : ""}</div>
          <span className={`text-xs px-2 py-0.5 rounded-full ${st.badge}`}>{st.label}</span>
        </div>
        <div className="text-sm text-gray-600 mt-0.5">{task.title}</div>
        <div className="flex items-center justify-between mt-1 text-xs text-gray-400">
          <span>{list.length ? `Чек-лист ${done}/${list.length}` : task.propertyName}</span>
          {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </div>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3">
          {task.description && <p className="text-sm text-gray-600">{task.description}</p>}
          {list.length > 0 && (
            <div className="space-y-1.5">
              {list.map((i) => (
                <label key={i.id} className="flex items-center gap-3 text-sm py-1">
                  <input
                    type="checkbox" className="w-5 h-5" checked={i.checked}
                    disabled={!task.mine || task.status === "completed" || task.status === "verified"}
                    onChange={(e) => onToggle(task, i.id, e.target.checked)}
                  />
                  <span className={i.checked ? "line-through text-gray-400" : "text-gray-800"}>{i.text}</span>
                </label>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            {!task.mine && (
              <button disabled={busy} onClick={() => onAction(task, "claim")}
                className="flex-1 h-11 rounded-lg bg-violet-600 text-white font-medium flex items-center justify-center gap-2 active:scale-95">
                <Hand className="w-4 h-4" /> Взяти собі
              </button>
            )}
            {task.mine && task.status === "pending" && (
              <button disabled={busy} onClick={() => onAction(task, "start")}
                className="flex-1 h-11 rounded-lg bg-blue-600 text-white font-medium flex items-center justify-center gap-2 active:scale-95">
                <Play className="w-4 h-4" /> Почати
              </button>
            )}
            {task.mine && (task.status === "pending" || task.status === "in_progress") && (
              <button disabled={busy} onClick={() => onAction(task, "complete")}
                className="flex-1 h-11 rounded-lg bg-green-600 text-white font-medium flex items-center justify-center gap-2 active:scale-95">
                <CheckCircle2 className="w-4 h-4" /> Готово
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function MyTasksPage() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [pushEnabled, setPushEnabled] = useState(() => typeof Notification !== "undefined" && Notification.permission === "granted");
  usePushNotifications(true);

  const { data: me } = useQuery({ queryKey: ["me-hk"], queryFn: () => apiFetch("/api/auth/me") });
  const { data, isLoading, refetch } = useQuery<Task[]>({
    queryKey: ["my-hk-tasks"],
    queryFn: () => apiFetch("/api/housekeeping/my-tasks"),
    refetchInterval: 30000,
  });

  const actionM = useMutation({
    mutationFn: ({ task, action }: { task: Task; action: "claim" | "start" | "complete" }) =>
      apiFetch(`/api/housekeeping/tasks/${task.id}/${action}`, { method: "POST", body: "{}" }),
    onSuccess: (_r, v) => {
      qc.invalidateQueries({ queryKey: ["my-hk-tasks"] });
      if (v.action === "complete") toast({ title: "Готово", description: `${v.task.unitName}: рецепцію повідомлено` });
    },
    onError: (e: any) => toast({ title: "Помилка", description: e.message, variant: "destructive" }),
  });
  const checkM = useMutation({
    mutationFn: ({ task, itemId, checked }: { task: Task; itemId: string; checked: boolean }) =>
      apiFetch(`/api/housekeeping/tasks/${task.id}/checklist`, { method: "PATCH", body: JSON.stringify({ itemId, checked }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["my-hk-tasks"] }),
    onError: (e: any) => toast({ title: "Помилка", description: e.message, variant: "destructive" }),
  });

  const tasks = data ?? [];
  const mine = tasks.filter((t) => t.mine && (t.status === "pending" || t.status === "in_progress"));
  const free = tasks.filter((t) => !t.mine);
  const doneToday = tasks.filter((t) => t.mine && (t.status === "completed" || t.status === "verified"));

  async function togglePush() {
    if (typeof Notification === "undefined") return;
    if (Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      setPushEnabled(perm === "granted");
      return;
    }
    if (Notification.permission === "denied") {
      toast({ title: "Push-сповіщення заблоковані", description: "Дозвольте їх у налаштуваннях браузера" });
      return;
    }
    setPushEnabled((v) => !v);
  }

  const section = (title: string, list: Task[], empty: string) => (
    <div className="space-y-2">
      <div className="text-xs font-semibold uppercase tracking-wider text-gray-400 px-1">{title} · {list.length}</div>
      {list.length === 0
        ? <div className="text-sm text-gray-400 bg-white rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center">{empty}</div>
        : list.map((t) => (
            <TaskCard key={t.id} task={t} busy={actionM.isPending}
              onAction={(task, action) => actionM.mutate({ task, action })}
              onToggle={(task, itemId, checked) => checkM.mutate({ task, itemId, checked })} />
          ))}
    </div>
  );

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col max-w-lg mx-auto">
      <div className="bg-white border-b px-4 py-3 flex items-center justify-between sticky top-0 z-10 shadow-sm">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-full bg-violet-600 flex items-center justify-center text-white"><Sparkles className="w-5 h-5" /></div>
          <div>
            <div className="font-bold text-gray-900 text-sm leading-tight">Мої завдання на сьогодні</div>
            {me?.name && <div className="text-xs text-gray-500">{me.name}</div>}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <a href={`${BASE}/meters`} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100" title="Показники лічильників"><Gauge className="w-4 h-4" /></a>
          <button onClick={() => refetch()} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100"><RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} /></button>
          <button onClick={togglePush} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100">
            {pushEnabled ? <Bell className="w-4 h-4 text-violet-600" /> : <BellOff className="w-4 h-4" />}
          </button>
          <button onClick={() => { localStorage.removeItem("hms_token"); window.location.href = `${BASE}/login`; }} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100"><LogOut className="w-4 h-4" /></button>
        </div>
      </div>
      <div className="p-4 space-y-5">
        {section("Мої", mine, "Немає призначених завдань")}
        {section("Можна взяти", free, "Вільних завдань немає")}
        {doneToday.length > 0 && section("Виконано сьогодні", doneToday, "")}
      </div>
    </div>
  );
}
