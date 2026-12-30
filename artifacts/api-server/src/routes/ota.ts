import { Router } from "express";
import { requireAuth } from "../lib/auth.js";

// No channel provider is connected yet. Reads stay empty (older sample rows in the
// database are not shown) and writes are refused rather than pretending to sync.
const router = Router();

const CHANNEL_META: Record<string, { label: string; color: string; logo: string }> = {
  booking_com: { label: "Booking.com", color: "bg-blue-600", logo: "🏨" },
  airbnb: { label: "Airbnb", color: "bg-red-500", logo: "🏠" },
  expedia: { label: "Expedia", color: "bg-yellow-500", logo: "✈️" },
  agoda: { label: "Agoda", color: "bg-red-700", logo: "🌏" },
  ostrovok: { label: "Ostrovok.ru", color: "bg-orange-500", logo: "🏝️" },
  direct: { label: "Прямий канал", color: "bg-green-600", logo: "📲" },
};

router.get("/stats", requireAuth, (_req, res) => {
  res.json({ totalChannels: 0, activeChannels: 0, errorChannels: 0, totalEvents: 0, newReservations: 0, cancelledReservations: 0, errors: 0 });
});
router.get("/channels", requireAuth, (_req, res) => { res.json({ channels: [], channelMeta: CHANNEL_META }); });
router.get("/logs", requireAuth, (_req, res) => { res.json({ logs: [], channelMeta: CHANNEL_META }); });
router.get("/mappings", requireAuth, (_req, res) => { res.json({ mappings: [] }); });
router.use(requireAuth, (_req, res) => {
  res.status(501).json({ error: "Підключення каналів продажу ще не реалізоване." });
});

export default router;
