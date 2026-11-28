import type { Request, Response, NextFunction } from "express";
import { verifyToken } from "./auth.js";

/** Roles that work in the field: their cabinet shows only their own work. */
export const FIELD_STAFF_ROLES = ["housekeeping", "technician"];

/**
 * Blocks покоївка/технік from guest, booking-money and finance APIs. Callers
 * without a token (public endpoints) or with another role pass through to the
 * router's own auth.
 */
export function denyFieldStaff(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    try {
      const { role } = verifyToken(header.substring(7));
      if (FIELD_STAFF_ROLES.includes(role)) {
        res.status(403).json({ error: "Forbidden", message: "Цей розділ недоступний для вашої ролі" });
        return;
      }
    } catch {
      /* invalid token: the router's requireAuth answers 401 */
    }
  }
  next();
}
