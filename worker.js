import { DurableObject } from "cloudflare:workers";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const DEFAULT_PASTE_ID = "DvqI7epF";

const FALLBACK_ACCOUNTS = [
  {
    dominio: "mixslot.metered.live",
    secretKey: "ZpijjiWvd_ElvnACkc7Roc9LJI3wOool_F2VFUugnJXJgc1Q",
    username: "d7556ac83ebc9a99197752a6",
    credential: "M2r1Fyw5ycGcptTC",
    acc_t: "hatonij425@bankours.com",
    status: "unavailable",
    reiniciaEm: "2026-12-01"
  },
  {
    dominio: "onybye.metered.live",
    secretKey: "4PtKDYT3ZR5iNuaUeQqtWbEkRxOY-_UXe7cZJty-SaDP5_31",
    username: "4403ddf2b9dcc48f918e5804",
    credential: "3XidVPUFSG5DU/rf",
    acc_t: "aaa@aaa",
    status: "active",
    reiniciaEm: "2026-12-01"
  }
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
}

// ==========================================
// 1. LOBBY MANAGER (Salas e Matchmaking)
// ==========================================
export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    let rooms = (await this.ctx.storage.get("rooms")) || {};

    const now = Date.now();
    let changed = false;
    for (const [code, room] of Object.entries(rooms)) {
      if (now - room.updatedAt > 30 * 60 * 1000) {
        delete rooms[code];
        changed = true;
      }
    }
    if (changed) {
      await this.ctx.storage.put("rooms", rooms);
    }

    if (url.pathname === "/rooms/create" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {}

      const code = Math.random().toString(36).substring(2, 8).toUpperCase();
      rooms[code] = {
        code,
        name: body.name || `Sala ${code}`,
        region: (body.region || "BR").toUpperCase(),
        players: 1,
        maxPlayers: Number(body.maxPlayers) || 10,
        createdAt: now,
        updatedAt: now
      };

      await this.ctx.storage.put("rooms", rooms);
      return jsonResponse({ ok: true, room: rooms[code] });
    }

    if (url.pathname === "/rooms/list" && request.method === "GET") {
      const region = (url.searchParams.get("region") || "").toUpperCase();
      let list = Object.values(rooms);
      if (region) {
        list = list.filter((r) => r.region === region);
      }
      return jsonResponse({ ok: true, rooms: list });
    }

    if (url.pathname === "/rooms/join" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {}

      const code = (body.code || "").toUpperCase();
      const room = rooms[code];

      if (!room) {
        return jsonResponse({ ok: false, error: "Sala não encontrada" }, 404);
      }

      if (room.players >= room.maxPlayers) {
        return jsonResponse({ ok: false, error: "Sala cheia" }, 409);
      }

      room.players += 1;
      room.updatedAt = now;
      await this.ctx.storage.put("rooms", rooms);

      return jsonResponse({ ok: true, room });
    }

    if (url.pathname === "/matchmaking/find" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {}

      const region = (body.region || "BR").toUpperCase();
      const available = Object.values(rooms).find(
        (r) => r.region === region && r.players < r.maxPlayers
      );

      if (available) {
        available.players += 1;
        available.updatedAt = now;
        await this.ctx.storage.put("rooms", rooms);
        return jsonResponse({ ok: true, matched: true, room: available });
      }

      const code = Math.random().toString(36).substring(2, 8).toUpperCase();
      rooms[code] = {
        code,
        name: `Sala ${code}`,
        region,
        players: 1,
        maxPlayers: 10,
        createdAt: now,
        updatedAt: now
      };

      await this.ctx.storage.put("rooms", rooms);
      return jsonResponse({ ok: true, matched: false, room: rooms[code] });
    }

    return jsonResponse({ ok: false, error: "Rota não encontrada" }, 404);
  }
}

// ==========================================
// 2. GAME ROOM (WebSocket + Sinalização de Voz)
// ==========================================
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("GameRoom online!");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const playerId = crypto.randomUUID();

    this.ctx.acceptWebSocket(server, [playerId]);

    server.send(JSON.stringify({
      type: "welcome",
      id: playerId
    }));

    this.broadcast({
      type: "playerJoined",
      id: playerId
    }, server);

    for (const socket of this.ctx.getWebSockets()) {
      if (socket === server) continue;
      const tags = this.ctx.getTags(socket);
      if (tags.length > 0) {
        server.send(JSON.stringify({
          type: "existingPlayer",
          id: tags[0]
        }));
      }
    }

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  sendToPlayer(targetId, payload) {
    const message = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      const tags = this.ctx.getTags(socket);
      if (tags[0] === targetId) {
        try {
          socket.send(message);
        } catch {}
        break;
      }
    }
  }

  webSocketMessage(socket, message) {
    let data;
    try {
      data = JSON.parse(
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message)
      );
    } catch {
      return;
    }

    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];
    if (!playerId || !data || typeof data.type !== "string") return;

    if (data.type === "move") {
      const x = Number(data.x);
      const y = Number(data.y);
      const z = Number(data.z);
      const rotation = Number(data.rotation);

      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(z) ||
        !Number.isFinite(rotation)
      ) return;

      this.broadcast({
        type: "playerMove",
        id: playerId,
        x,
        y,
        z,
        rotation
      }, socket);
      return;
    }

    if (
      data.type === "voice-join" ||
      data.type === "voice-leave" ||
      data.type === "voice-offer" ||
      data.type === "voice-answer" ||
      data.type === "voice-ice"
    ) {
      const outgoing = {
        type: data.type,
        from: playerId,
        offer: data.offer || null,
        answer: data.answer || null,
        candidate: data.candidate || null
      };

      if (data.to) {
        this.sendToPlayer(String(data.to), outgoing);
      } else {
        this.broadcast(outgoing, socket);
      }
    }
  }

  webSocketClose(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];
    if (!playerId) return;

    this.broadcast({ type: "playerLeft", id: playerId }, socket);
    this.broadcast({ type: "voice-leave", from: playerId }, socket);
  }

  webSocketError(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];
    if (!playerId) return;

    this.broadcast({ type: "playerLeft", id: playerId }, socket);
    this.broadcast({ type: "voice-leave", from: playerId }, socket);
  }

  broadcast(data, exceptSocket = null) {
    const message = typeof data === "string" ? data : JSON.stringify(data);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exceptSocket) continue;
      try {
        socket.send(message);
      } catch {}
    }
  }
}

// ==========================================
// 3. METERED / PASTEFY (DvqI7epF)
// ==========================================
function buildIceServers(acc) {
  if (!acc || !acc.dominio) {
    return [{ urls: "stun:stun.l.google.com:19302" }];
  }

  const servers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: `stun:${acc.dominio}:80` }
  ];

  if (acc.username && acc.credential) {
    servers.push({
      urls: [
        `turn:${acc.dominio}:80?transport=udp`,
        `turn:${acc.dominio}:80?transport=tcp`,
        `turn:${acc.dominio}:443?transport=tcp`
      ],
      username: acc.username,
      credential: acc.credential
    });
  }

  return servers;
}

async function loadAccounts(env) {
  const pasteId = env.PASTEFY_PASTE_ID || DEFAULT_PASTE_ID;
  const url = `https://pastefy.app/${pasteId}/raw`;
  const cacheSeconds = Number(env.METERED_CACHE_SECONDS) || 300;

  try {
    const res = await fetch(url, {
      cf: { cacheTtl: cacheSeconds, cacheEverything: true }
    });
    const parsed = await res.json();
    if (Array.isArray(parsed) && parsed.length > 0) {
      return { pasteId, accounts: parsed };
    }
  } catch {}

  return { pasteId, accounts: FALLBACK_ACCOUNTS };
}

async function getActiveAccountConfig(env) {
  const { pasteId, accounts } = await loadAccounts(env);

  let idx = accounts.findIndex((a) => a.status === "active");
  if (idx === -1) {
    const envIdx = Number(env.ACTIVE_TURN_INDEX);
    idx = Number.isInteger(envIdx) && accounts[envIdx] ? envIdx : 0;
  }

  const chosen = accounts[idx] || accounts[0];

  return {
    ok: true,
    pasteId,
    activeIndex: idx,
    domain: chosen.dominio,
    status: chosen.status,
    reiniciaEm: chosen.reiniciaEm,
    iceServers: buildIceServers(chosen)
  };
}

// ==========================================
// 4. ROTEADOR PRINCIPAL DO WORKER
// ==========================================
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, status: "healthy", timestamp: Date.now() });
    }

    if (url.pathname === "/ice-config" && request.method === "GET") {
      const config = await getActiveAccountConfig(env);
      return jsonResponse(config);
    }

    if (url.pathname === "/ice-config/status" && request.method === "POST") {
      const { pasteId, accounts } = await loadAccounts(env);
      const active = accounts.find((a) => a.status === "active") || accounts[0];
      return jsonResponse({
        ok: true,
        pasteId,
        domain: active?.dominio || null,
        status: active?.status || null,
        reiniciaEm: active?.reiniciaEm || null,
        quotaMb: Number(env.TURN_QUOTA_MB) || 480,
        resetDays: Number(env.TURN_RESET_DAYS) || 30
      });
    }

    if (url.pathname === "/ice-config/report-failure" && request.method === "POST") {
      return jsonResponse({ ok: true, reported: true });
    }

    if (
      url.pathname.startsWith("/rooms/") ||
      url.pathname === "/matchmaking/find"
    ) {
      const lobbyId = env.LOBBY_MANAGER.idFromName("GLOBAL-LOBBY");
      const lobby = env.LOBBY_MANAGER.get(lobbyId);
      return lobby.fetch(request);
    }

    if (url.pathname === "/game") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response(
          "O servidor multiplayer está online. Use WebSocket.",
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const roomCode = (url.searchParams.get("room") || "GAME-ROOM-001").toUpperCase();
      const id = env.GAME_ROOM.idFromName(roomCode);
      const room = env.GAME_ROOM.get(id);
      return room.fetch(request);
    }

    return jsonResponse({
      ok: true,
      service: "ONY Multiplayer Server",
      endpoints: [
        "POST /rooms/create",
        "GET /rooms/list?region=BR",
        "POST /rooms/join",
        "POST /matchmaking/find",
        "GET /game?room=CODIGO",
        "GET /ice-config",
        "POST /ice-config/report-failure",
        "POST /ice-config/status",
        "GET /health"
      ]
    });
  }
};
