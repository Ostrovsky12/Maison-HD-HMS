export const API = import.meta.env.BASE_URL.replace(/\/waiter\/?$/, "") + "/api";

export async function apiFetch(path: string, opts?: RequestInit) {
  const token = localStorage.getItem("waiter_token");
  const r = await fetch(`${API}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts?.headers || {}),
    },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || r.statusText);
  return j;
}

/**
 * Cancel a dish. A dish that is already cooking/ready/served needs a reason
 * and a manager (the manager's own login or their POS PIN): the server answers
 * REASON_REQUIRED / MANAGER_APPROVAL_REQUIRED and we ask once, then retry.
 * Returns null if the waiter dismissed the prompt.
 */
export async function cancelOrderItem(itemId: number): Promise<any | null> {
  const send = async (body: Record<string, unknown>) => {
    const token = localStorage.getItem("waiter_token");
    const r = await fetch(`${API}/fb/order-items/${itemId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ status: "cancelled", ...body }),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, j };
  };
  let res = await send({});
  if (!res.ok && (res.j.code === "REASON_REQUIRED" || res.j.code === "MANAGER_APPROVAL_REQUIRED")) {
    const reason = window.prompt("Страву вже готують. Причина скасування:")?.trim();
    if (!reason) return null;
    const managerPin = window.prompt("PIN менеджера для підтвердження:")?.trim();
    if (!managerPin) return null;
    res = await send({ reason, managerPin });
  }
  if (!res.ok) throw new Error(res.j.error || "Не вдалося скасувати страву");
  return res.j;
}
