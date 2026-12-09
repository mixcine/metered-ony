import { DurableObject } from "cloudflare:workers";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Room-Code"
};

const DEFAULT_PASTE_ID = "DvqI7epF";
const DEFAULT_ROOM_IDLE_MS = 5 * 60 * 1000; // 5 minutos

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
}

function getIdleMs(env) {
  const parsed = Number(env?.ROOM_IDLE_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ROOM_IDLE_MS;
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

  async pruneExpiredRooms(now = Date.now()) {
    const idleMs = getIdleMs(this.env);
    let rooms = (await this.ctx.storage.get("rooms")) || {};
    let changed = false;
    let nextExpiry = null;

    for (const [code, room] of Object.entries(rooms)) {
      const updatedAt = Number(room.updatedAt) || Number(room.createdAt) || 0;
      const expiresAt = updatedAt + idleMs;

      if (now >= expiresAt || (Number(room.players) || 0) <= 0) {
        delete rooms[code];
        changed = true;
      } else if (nextExpiry === null || expiresAt < nextExpiry) {
        nextExpiry = expiresAt;
      }
    }

    if (changed) {
      await this.ctx.storage.put("rooms", rooms);
    }

    if (nextExpiry !== null) {
      await this.ctx.storage.setAlarm(nextExpiry);
    } else {
      await this.ctx.storage.deleteAlarm();
    }

    return rooms;
  }

  async alarm() {
    await this.pruneExpiredRooms(Date.now());
  }

  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const now = Date.now();
    let rooms = await this.pruneExpiredRooms(now);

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
      await this.ctx.storage.setAlarm(now + getIdleMs(this.env));
      return jsonResponse({ ok: true, room: rooms[code] });
    }

    if (url.pathname === "/rooms/list" && request.method === "GET") {
      const region = (url.searchParams.get("region") || "").toUpperCase();
      let list = Object.values(rooms).filter((r) => (Number(r.players) || 0) > 0);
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
      await this.ctx.storage.setAlarm(now + getIdleMs(this.env));

      return jsonResponse({ ok: true, room });
    }

    if (url.pathname === "/rooms/leave" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {}

      const code = (body.code || "").toUpperCase();
      const room = rooms[code];

      if (!room) {
        return jsonResponse({ ok: true, removed: false, code });
      }

      room.players = Math.max(0, (Number(room.players) || 1) - 1);
      room.updatedAt = now;

      if (room.players <= 0) {
        delete rooms[code];
        await this.ctx.storage.put("rooms", rooms);
        await this.pruneExpiredRooms(now);
        return jsonResponse({ ok: true, removed: true, code });
      }

      await this.ctx.storage.put("rooms", rooms);
      await this.ctx.storage.setAlarm(now + getIdleMs(this.env));
      return jsonResponse({ ok: true, removed: false, room });
    }

    if (url.pathname === "/rooms/cleanup" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {}

      const code = (body.code || "").toUpperCase();
      let removed = false;

      if (code && rooms[code]) {
        delete rooms[code];
        removed = true;
        await this.ctx.storage.put("rooms", rooms);
        await this.pruneExpiredRooms(now);
      }

      return jsonResponse({ ok: true, removed, code });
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
        await this.ctx.storage.setAlarm(now + getIdleMs(this.env));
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
      await this.ctx.storage.setAlarm(now + getIdleMs(this.env));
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

  async destroyEmptyRoom() {
    if (this.ctx.getWebSockets().length > 0) {
      return;
    }

    const roomCode = await this.ctx.storage.get("roomCode");
    await this.ctx.storage.deleteAll();

    if (roomCode) {
      try {
        const lobbyId = this.env.LOBBY_MANAGER.idFromName("GLOBAL-LOBBY");
        const lobby = this.env.LOBBY_MANAGER.get(lobbyId);
        await lobby.fetch("https://internal/rooms/cleanup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: roomCode })
        });
      } catch {}
    }
  }

  async alarm() {
    await this.destroyEmptyRoom();
  }

  async fetch(request) {
    const headerCode = (request.headers.get("X-Room-Code") || "").toUpperCase();
    if (headerCode) {
      await this.ctx.storage.put("roomCode", headerCode);
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      if (this.ctx.getWebSockets().length === 0) {
        await this.destroyEmptyRoom();
      }
      return new Response("GameRoom online!");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const playerId = crypto.randomUUID();

    this.ctx.acceptWebSocket(server, [playerId]);
    await this.ctx.storage.deleteAlarm();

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

  async webSocketClose(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];
    if (playerId) {
      this.broadcast({ type: "playerLeft", id: playerId }, socket);
      this.broadcast({ type: "voice-leave", from: playerId }, socket);
    }

    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + 5000);
    }
  }

  async webSocketError(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];
    if (playerId) {
      this.broadcast({ type: "playerLeft", id: playerId }, socket);
      this.broadcast({ type: "voice-leave", from: playerId }, socket);
    }

    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + 5000);
    }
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
// 3. METERED / PASTEFY (100% do Pastefy)
// ==========================================
async function loadAccountsFromPastefy(env) {
  const pasteId = env.PASTEFY_PASTE_ID || DEFAULT_PASTE_ID;
  const url = env.METERED_ACCOUNTS_URL || `https://pastefy.app/${pasteId}/raw`;
  const cacheSeconds = Number(env.METERED_CACHE_SECONDS) || 300;

  const res = await fetch(url, {
    cf: { cacheTtl: cacheSeconds, cacheEverything: true }
  });

  if (!res.ok) {
    throw new Error(`Falha ao buscar Pastefy: HTTP ${res.status}`);
  }

  const parsed = await res.json();
  const accounts = Array.isArray(parsed) ? parsed : (parsed.accounts || []);

  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("Nenhuma conta encontrada no Pastefy");
  }

  return { pasteId, accounts };
}

async function getActiveAccountConfig(env) {
  const { pasteId, accounts } = await loadAccountsFromPastefy(env);

  let idx = accounts.findIndex((a) => a && a.status === "active");
  if (idx === -1) {
    const envIdx = Number(env.ACTIVE_TURN_INDEX);
    idx = Number.isInteger(envIdx) && accounts[envIdx] ? envIdx : 0;
  }

  const chosen = accounts[idx];

  return {
    ok: true,
    pasteId,
    activeIndex: idx,
    dominio: chosen.dominio,
    secretKey: chosen.secretKey,
    username: chosen.username,
    credential: chosen.credential,
    acc_t: chosen.acc_t,
    status: chosen.status,
    reiniciaEm: chosen.reiniciaEm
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
      try {
        const config = await getActiveAccountConfig(env);
        return jsonResponse(config);
      } catch (err) {
        return jsonResponse(
          { ok: false, error: err && err.message ? err.message : "Erro no Pastefy" },
          502
        );
      }
    }

    if (url.pathname === "/ice-config/status" && request.method === "POST") {
      try {
        const { pasteId, accounts } = await loadAccountsFromPastefy(env);
        const active = accounts.find((a) => a && a.status === "active") || accounts[0];
        return jsonResponse({
          ok: true,
          pasteId,
          dominio: active?.dominio || null,
          status: active?.status || null,
          reiniciaEm: active?.reiniciaEm || null,
          quotaMb: Number(env.TURN_QUOTA_MB) || 480,
          resetDays: Number(env.TURN_RESET_DAYS) || 30
        });
      } catch (err) {
        return jsonResponse(
          { ok: false, error: err && err.message ? err.message : "Erro ao consultar status" },
          502
        );
      }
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

      const forwardedRequest = new Request(request, {
        headers: new Headers(request.headers)
      });
      forwardedRequest.headers.set("X-Room-Code", roomCode);

      return room.fetch(forwardedRequest);
    }

    return jsonResponse({
      ok: true,
      service: "ONY Multiplayer Server",
      endpoints: [
        "POST /rooms/create",
        "GET /rooms/list?region=BR",
        "POST /rooms/join",
        "POST /rooms/leave",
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
