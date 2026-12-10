---
name: Servio External Service static proxy
description: How Maison HD reaches Servio External Service through the static VPS proxy and how Servio normalizes phone lookup
---

Servio's Cloudflare on `dogoda-svc.servio.support` requires a static IP allowlist and blocks dynamic cloud egress with HTTP 403 `cf-mitigated: challenge`.

**Why:** Servio IT only allows static IP whitelisting (not header-only Cloudflare bypass). Requests must route through the user's Caddy reverse proxy on `servio-proxy.maison-hd.com` (static IPv4 `77.83.101.30`), authenticated with `X-Servio-Proxy-Token`.

**How to apply:**
- Route Servio External Service (and ReservationService) calls through `SERVIO_PROXY_URL` (`https://servio-proxy.maison-hd.com`) with `X-Servio-Proxy-Token`.
- Always strip a leading `SERVIO_PROXY_TOKEN=` prefix and trim whitespace when reading `SERVIO_PROXY_TOKEN` from env.
- On DOGODA's Servio HMS (`06.01.193`), `GetGuestsModified` (`PhoneNumber` / `ComplexSearch`) and `SearchClients` normalize Ukrainian phone formats (`+380...`, `0...`, `380...`, last 9 digits) and return `Room.RoomType.RoomTypeName` (category) cleanly.
- `SendMessageFromHotel` (06.01.249+) and `GuestCheckIn` (06.01.259+) are unavailable until Servio updates DOGODA's HMS version.
