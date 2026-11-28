/**
 * Field staff (покоївка, технік) get a narrow cabinet: only their own work,
 * no guests, bookings or finances. The API enforces the same split
 * (api-server denyFieldStaff); this only shapes navigation.
 */
export const FIELD_ROLE_HOME: Record<string, string> = {
  housekeeping: "/my-tasks",
  technician: "/tech",
};

const FIELD_ROLE_PATHS: Record<string, string[]> = {
  housekeeping: ["/my-tasks", "/housekeeping", "/meters", "/profile"],
  technician: ["/tech", "/maintenance", "/meters", "/profile"],
};

export const ROLE_LABELS: Record<string, string> = {
  owner: "Власник",
  manager: "Менеджер",
  reception: "Рецепція",
  housekeeping: "Покоївка",
  technician: "Технік",
  cashier: "Касир",
  waiter: "Офіціант",
  super_admin: "Адмін",
};

export function isFieldRole(role: string | null | undefined): boolean {
  return !!role && role in FIELD_ROLE_PATHS;
}

export function homeForRole(role: string | null | undefined): string {
  return (role && FIELD_ROLE_HOME[role]) || "/dashboard";
}

export function isPathAllowedForRole(role: string | null | undefined, path: string): boolean {
  if (!isFieldRole(role)) return true;
  const clean = path.split("?")[0];
  return FIELD_ROLE_PATHS[role as string].some((p) => clean === p || clean.startsWith(`${p}/`));
}
