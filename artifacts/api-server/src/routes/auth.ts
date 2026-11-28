import { Router } from "express";
import { db } from "@workspace/db";
import { usersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { signToken, hashPassword, comparePassword, requireAuth } from "../lib/auth.js";
import rateLimit from "express-rate-limit";
import { getOrgEntitlements } from "../lib/entitlements.js";

const router = Router();

// Max 10 login attempts per IP per 15 minutes — prevents brute-force
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Забагато спроб входу. Спробуйте через 15 хвилин." },
});

router.post("/login", loginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    res.status(400).json({ error: "Bad Request", message: "Email and password required" });
    return;
  }
  const [user] = await db.select().from(usersTable).where(eq(usersTable.email, email)).limit(1);
  if (!user || !user.isActive) {
    res.status(401).json({ error: "Unauthorized", message: "Invalid credentials" });
    return;
  }
  const valid = await comparePassword(password, user.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Unauthorized", message: "Invalid credentials" });
    return;
  }
  const token = signToken({
    userId: user.id,
    email: user.email,
    role: user.role,
    organizationId: user.organizationId,
    propertyId: user.propertyId,
  });
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      organizationId: user.organizationId,
      propertyId: user.propertyId,
      isActive: user.isActive,
      createdAt: user.createdAt,
    },
  });
});

router.get("/me", requireAuth, async (req, res) => {
  const { userId } = (req as any).user;
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) {
    res.status(404).json({ error: "Not Found", message: "User not found" });
    return;
  }
  res.json({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    organizationId: user.organizationId,
    propertyId: user.propertyId,
    isActive: user.isActive,
    createdAt: user.createdAt,
    // Effective modules for the UI (null = super_admin, unrestricted).
    modules: user.role === "super_admin" || !user.organizationId
      ? null
      : (await getOrgEntitlements(user.organizationId)).modules,
  });
});

router.patch("/me/profile", requireAuth, async (req, res) => {
  const { userId } = (req as any).user;
  const { name, currentPassword, newPassword } = req.body;

  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) {
    res.status(404).json({ error: "Not Found", message: "User not found" });
    return;
  }

  const updates: any = { updatedAt: new Date() };

  if (name !== undefined && name.trim()) {
    updates.name = name.trim();
  }

  if (newPassword) {
    if (!currentPassword) {
      res.status(400).json({ error: "Bad Request", message: "Потрібен поточний пароль" });
      return;
    }
    const valid = await comparePassword(currentPassword, user.passwordHash);
    if (!valid) {
      res.status(400).json({ error: "Bad Request", message: "Поточний пароль невірний" });
      return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: "Bad Request", message: "Новий пароль має бути мінімум 6 символів" });
      return;
    }
    updates.passwordHash = await hashPassword(newPassword);
  }

  const [updated] = await db.update(usersTable).set(updates).where(eq(usersTable.id, userId)).returning();
  res.json({
    id: updated.id,
    email: updated.email,
    name: updated.name,
    role: updated.role,
    organizationId: updated.organizationId,
    propertyId: updated.propertyId,
    isActive: updated.isActive,
    createdAt: updated.createdAt,
  });
});

router.post("/logout", requireAuth, (_req, res) => {
  res.json({ success: true, message: "Logged out" });
});

// NOTE: POST /admin-upsert-user was removed. It created or overwrote any user
// (including super_admin) behind a shared password, and accepted an empty
// password when SUPER_ADMIN_PASSWORD was unset. Manage users through the
// authenticated super-admin / users APIs instead.

export default router;
