import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 5;
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6]
];

const DEFAULT_PASTEFY_FOLDER_ID = "DvqI7epF";
const DEFAULT_PASTEFY_ACCOUNTS_URL = `https://pastefy.app/api/v2/folder/${DEFAULT_PASTEFY_FOLDER_ID}`;
const DEFAULT_PASTEFY_API_KEY = "azDU9ymipfLylrMeESJn0jna3WptNUwNBv25Nxt5mxK6FVyY4KtB9G9c59Z5";

const SIGNAL_TYPES = new Set(["webrtcSignal", "rtc-offer", "rtc-answer", "rtc-ice"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

let memoryAccountsCache = {
  items: null,
  expiresAt: 0
};

let activeRotationOffset = 0;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function jsonCors(data, status = 200) {
  return json(data, status, CORS_HEADERS);
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

function normalizePathname(rawPathname) {
  return String(rawPathname || "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

function normalizeRegion(value) {
  return String(value || "BR").trim().toUpperCase() === "EU" ? "EU" : "BR";
}

function safeRoomName(value) {
  return typeof value === "string" ? value.trim().slice(0, 32) : "";
}

function normalizeCode(value) {
  return safeRoomName(value).toUpperCase();
}

function makeRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length]).join("");
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function getLobbyStub(env) {
  return env.LOBBY_MANAGER.get(env.LOBBY_MANAGER.idFromName("global-lobby"));
}

function getPastefyConfig(env) {
  const folderId = String(env.PASTEFY_FOLDER_ID || DEFAULT_PASTEFY_FOLDER_ID).trim();
  const url = String(
    env.METERED_ACCOUNTS_URL || `https://pastefy.app/api/v2/folder/${folderId}` || DEFAULT_PASTEFY_ACCOUNTS_URL
  ).trim();
  const apiKey = String(env.PASTEFY_API_KEY || DEFAULT_PASTEFY_API_KEY).trim();

  const folderMatch = url.match(/\/folder\/([a-zA-Z0-9_-]+)/);
  const directMatch = url.match(/pastefy\.app\/([a-zA-Z0-9_-]+)/);

  const pasteId = env.PASTEFY_PASTE_ID
    ? String(env.PASTEFY_PASTE_ID).trim()
    : folderMatch
      ? folderMatch[1]
      : directMatch
        ? directMatch[1]
        : folderId;

  return { url, apiKey, pasteId, folderId };
}

function clearMeteredCache(pastefyUrl) {
  memoryAccountsCache = { items: null, expiresAt: 0 };
  if (pastefyUrl) {
    const cacheKey = new Request(`https://cache.internal/pastefy-metered?u=${encodeURIComponent(pastefyUrl)}`);
    caches.default.delete(cacheKey).catch(() => {});
  }
}

function isAccountUsable(acc, todayIso) {
  const status = String(acc.status || "").toLowerCase();
  if (!status || status === "active" || status === "available" || status === "ok") {
    return true;
  }
  if (acc.reiniciaEm && todayIso >= String(acc.reiniciaEm).slice(0, 10)) {
    return true;
  }
  return false;
}

function extractPastefyArray(rawText) {
  let data = typeof rawText === "string" ? JSON.parse(rawText) : rawText;

  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (typeof data.contents === "string") {
      data = JSON.parse(data.contents);
    } else if (Array.isArray(data.pastes)) {
      data = data.pastes;
    } else if (data.folder && Array.isArray(data.folder.pastes)) {
      data = data.folder.pastes;
    } else if (data.data) {
      data = typeof data.data === "string" ? JSON.parse(data.data) : data.data;
    }
  }

  if (Array.isArray(data) && data.length > 0 && data[0]?.contents !== undefined) {
    data = typeof data[0].contents === "string" ? JSON.parse(data[0].contents) : data[0].contents;
  }

  return data;
}

function parsePastefyAccounts(rawText) {
  const data = extractPastefyArray(rawText);

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Lista de credenciais no Pastefy inválida ou vazia.");
  }

  const valid = data
    .map((item, idx) => {
      const dominio = String(item?.dominio || item?.domain || "").trim();
      const secretKey = String(item?.secretKey || "").trim();
      return {
        label: String(item?.label || dominio || `Conta_${idx + 1}`).trim(),
        dominio,
        secretKey,
        username: String(item?.username || "").trim(),
        credential: String(item?.credential || "").trim(),
        status: String(item?.status || "").trim(),
        reiniciaEm: item?.reiniciaEm ? String(item.reiniciaEm).trim() : ""
      };
    })
    .filter((acc) => acc.username && acc.credential);

  if (valid.length === 0) {
    throw new Error("Nenhuma credencial válida encontrada no Pastefy.");
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const usable = valid.filter((acc) => isAccountUsable(acc, todayIso));
  return usable.length > 0 ? usable : valid;
}

async function getMeteredAccounts(env, { force = false } = {}) {
  const now = Date.now();
  if (!force && memoryAccountsCache.items?.length && now < memoryAccountsCache.expiresAt) {
    return memoryAccountsCache.items;
  }

  const ttlSec = Math.max(30, Number(env.METERED_CACHE_SECONDS || 300) || 300);
  const { url: pastefyUrl } = getPastefyConfig(env);

  if (!pastefyUrl) {
    throw new Error("URL do Pastefy (METERED_ACCOUNTS_URL) não configurada.");
  }

  try {
    const cache = caches.default;
    const cacheKey = new Request(`https://cache.internal/pastefy-metered?u=${encodeURIComponent(pastefyUrl)}`);

    if (!force) {
      const cachedResp = await cache.match(cacheKey);
      if (cachedResp) {
        const parsed = parsePastefyAccounts(await cachedResp.text());
        memoryAccountsCache = { items: parsed, expiresAt: now + ttlSec * 1000 };
        return parsed;
      }
    }

    const resp = await fetch(pastefyUrl, {
      headers: { Accept: "application/json, text/plain;q=0.9" },
      cf: { cacheTtl: ttlSec, cacheEverything: true }
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ao buscar Pastefy`);
    }

    const parsed = parsePastefyAccounts(await resp.text());
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(parsed), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${ttlSec}`
        }
      })
    );

    memoryAccountsCache = { items: parsed, expiresAt: now + ttlSec * 1000 };
    return parsed;
  } catch (err) {
    if (memoryAccountsCache.items?.length) {
      return memoryAccountsCache.items;
    }
    throw err;
  }
}

async function updatePastefyAccount(env, { username, dominio, patch }) {
  const { url: pastefyUrl, apiKey, pasteId } = getPastefyConfig(env);
  if (!apiKey) {
    throw new Error("PASTEFY_API_KEY não configurada.");
  }

  const endpoint = `https://pastefy.app/api/v2/paste/${encodeURIComponent(pasteId)}`;
  const authHeaders = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json"
  };

  const getResp = await fetch(endpoint, { headers: authHeaders });
  if (!getResp.ok) {
    throw new Error(`Falha ao ler paste no Pastefy (${getResp.status})`);
  }

  const pastePayload = await getResp.json();
  const rawContent = pastePayload?.paste?.content ?? pastePayload?.content ?? "[]";
  const parsedContent = typeof rawContent === "string" ? JSON.parse(rawContent) : rawContent;
  const accounts = Array.isArray(parsedContent) ? parsedContent : extractPastefyArray(parsedContent);

  if (!Array.isArray(accounts)) {
    throw new Error("Conteúdo do paste não é um array JSON.");
  }

  const targetIndex = accounts.findIndex(
    (acc) =>
      (username && String(acc?.username || "").trim() === username) ||
      (dominio && String(acc?.dominio || acc?.domain || "").trim() === dominio)
  );

  if (targetIndex === -1) {
    throw new Error("Conta não encontrada no Pastefy.");
  }

  accounts[targetIndex] = {
    ...accounts[targetIndex],
    ...patch
  };

  const putResp = await fetch(endpoint, {
    method: "PUT",
    headers: {
      ...authHeaders,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      content: JSON.stringify(accounts, null, 2)
    })
  });

  if (!putResp.ok) {
    throw new Error(`Falha ao atualizar paste no Pastefy (${putResp.status})`);
  }

  clearMeteredCache(pastefyUrl);
  return accounts[targetIndex];
}

function buildIceServersForAccount(account) {
  const { username, credential } = account;
  const turnEndpoints = [
    "turn:global.relay.metered.ca:80",
    "turn:global.relay.metered.ca:80?transport=tcp",
    "turn:global.relay.metered.ca:443",
    "turns:global.relay.metered.ca:443?transport=tcp"
  ];

  return [
    { urls: "stun:stun.relay.metered.ca:80" },
    { urls: "stun:stun.cloudflare.com:3478" },
    ...turnEndpoints.map((urls) => ({ urls, username, credential }))
  ];
}

function resolveAccountIndex(url, env, totalAccounts) {
  const rawIdx = url.searchParams.get("account") ?? url.searchParams.get("accountIndex");
  const baseIdx = Math.max(0, Number(env.ACTIVE_TURN_INDEX || 0) || 0) + activeRotationOffset;
  const parsedIdx = rawIdx !== null ? Math.max(0, Number(rawIdx) || 0) : baseIdx;
  return parsedIdx % totalAccounts;
}

function formatIceConfigResponse(accounts, safeIndex, extra = {}) {
  const selected = accounts[safeIndex];
  return jsonCors({
    ok: true,
    accountIndex: safeIndex,
    totalAccounts: accounts.length,
    accountLabel: selected.label,
    dominio: selected.dominio || null,
    username: selected.username,
    status: selected.status || null,
    reiniciaEm: selected.reiniciaEm || null,
    iceServers: buildIceServersForAccount(selected),
    ...extra
  });
}

export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const rooms = await ctx.storage.get("rooms");
      this.rooms = rooms && typeof rooms === "object" ? rooms : {};
    });
  }

  async saveRooms() {
    await this.ctx.storage.put("rooms", this.rooms);
  }

  async createRoom({ region, name, code: customCode = "" }) {
    let code = normalizeCode(customCode);
    if (!code) {
      do {
        code = makeRoomCode();
      } while (this.rooms[code]);
    }

    const now = Date.now();
    this.rooms[code] = {
      code,
      name,
      region,
      players: 0,
      maxPlayers: MAX_PLAYERS,
      status: "waiting",
      createdAt: now,
      updatedAt: now
    };

    await this.saveRooms();
    return code;
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const pathname = normalizePathname(url.pathname);
    const body = request.method === "POST" ? await readJson(request) : null;

    if (pathname === "/internal/room" && request.method === "GET") {
      const code = normalizeCode(url.searchParams.get("code"));
      const region = normalizeRegion(url.searchParams.get("region"));
      let room = this.rooms[code];
      if (!room && code) {
        await this.createRoom({ region, name: `Sala ${code}`, code });
        room = this.rooms[code];
      }
      return room
        ? json({ ok: true, room })
        : json({ ok: false, error: "Sala não encontrada." }, 404);
    }

    if (pathname === "/internal/update" && request.method === "POST") {
      if (!body || typeof body.code !== "string") {
        return json({ error: "Dados inválidos." }, 400);
      }
      const code = normalizeCode(body.code);
      const players = Number(body.players);
      const safePlayers = Number.isFinite(players)
        ? Math.max(0, Math.min(MAX_PLAYERS, Math.floor(players)))
        : 0;

      if (!this.rooms[code] && safePlayers > 0) {
        this.rooms[code] = {
          code,
          name: `Sala ${code}`,
          region: normalizeRegion(body.region),
          players: safePlayers,
          maxPlayers: MAX_PLAYERS,
          status: safePlayers >= MAX_PLAYERS ? "full" : "waiting",
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
      } else if (this.rooms[code]) {
        const room = this.rooms[code];
        room.players = safePlayers;
        room.updatedAt = Date.now();
        if (room.players === 0) {
          delete this.rooms[code];
        } else {
          room.status = room.players >= MAX_PLAYERS ? "full" : "waiting";
          this.rooms[code] = room;
        }
      }

      await this.saveRooms();
      return json({ ok: true });
    }

    if (pathname === "/rooms/create" && request.method === "POST") {
      const region = normalizeRegion(body?.region);
      const name = safeRoomName(body?.name) || "Partida ONY";
      const code = await this.createRoom({ region, name });
      return json({ ok: true, code, room: this.rooms[code], maxPlayers: MAX_PLAYERS }, 201);
    }

    if (pathname === "/rooms/list" && request.method === "GET") {
      const requestedRegion = url.searchParams.get("region");
      const region = requestedRegion ? normalizeRegion(requestedRegion) : null;
      const rooms = Object.values(this.rooms)
        .filter((room) => room.players < MAX_PLAYERS && (!region || room.region === region))
        .sort((a, b) => b.updatedAt - a.updatedAt);

      return json({ ok: true, rooms, maxPlayers: MAX_PLAYERS });
    }

    if (pathname === "/rooms/join" && request.method === "POST") {
      const code = normalizeCode(body?.code);
      const region = normalizeRegion(body?.region);
      let room = this.rooms[code];
      if (!room) {
        if (!code) {
          return json({ ok: false, error: "Código de sala inválido." }, 404);
        }
        await this.createRoom({ region, name: `Sala ${code}`, code });
        room = this.rooms[code];
      }
      if (room.players >= MAX_PLAYERS) {
        return json({ ok: false, error: "Esta sala está cheia." }, 409);
      }
      return json({
        ok: true,
        code,
        region: room.region,
        roomName: room.name,
        players: room.players,
        maxPlayers: MAX_PLAYERS
      });
    }

    if (pathname === "/matchmaking/find" && request.method === "POST") {
      const region = normalizeRegion(body?.region);
      const available = Object.values(this.rooms)
        .filter((room) => room.region === region && room.players < MAX_PLAYERS)
        .sort((a, b) => b.players - a.players || b.updatedAt - a.updatedAt)[0];

      if (available) {
        return json({
          ok: true,
          code: available.code,
          region: available.region,
          players: available.players,
          maxPlayers: MAX_PLAYERS,
          created: false
        });
      }

      const code = await this.createRoom({ region, name: "Partida rápida" });
      return json(
        { ok: true, code, region, players: 0, maxPlayers: MAX_PLAYERS, created: true },
        201
      );
    }

    return json({ error: "Rota do LobbyManager não encontrada." }, 404);
  }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.moveSequence = 0;
    this.playerStates = new Map();
    this.tttPlayers = new Map();
    this.resetMatchState();

    this.ready = ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get("gameState");
      if (saved) {
        this.board = Array.isArray(saved.board) && saved.board.length === 9 ? saved.board : this.board;
        this.turn = saved.turn || "X";
        this.winner = saved.winner || null;
        this.draw = Boolean(saved.draw);
        this.moveSequence = Number(saved.moveSequence) || 0;
        this.tttPlayers = new Map(Array.isArray(saved.tttPlayers) ? saved.tttPlayers : []);
      }

      for (const socket of this.ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment();
        if (attachment?.playerId) {
          this.playerStates.set(attachment.playerId, attachment.state || this.defaultPlayerState());
        }
      }
    });
  }

  defaultPlayerState() {
    return { x: 0, y: 0, z: 0, rotation: 0, micActive: false };
  }

  updatePlayerState(socket, playerId, patch) {
    const current = this.playerStates.get(playerId) || this.defaultPlayerState();
    const next = { ...current, ...patch };
    this.playerStates.set(playerId, next);
    socket.serializeAttachment({ playerId, state: next });
    return next;
  }

  resetMatchState() {
    this.board = Array(9).fill(null);
    this.turn = "X";
    this.winner = null;
    this.draw = false;
  }

  evaluateBoard() {
    for (const [a, b, c] of WIN_LINES) {
      if (this.board[a] && this.board[a] === this.board[b] && this.board[a] === this.board[c]) {
        this.winner = this.board[a];
        return;
      }
    }
    if (this.board.every((cell) => cell !== null)) {
      this.draw = true;
    }
  }

  async getRoomSnapshot() {
    return {
      players: Array.from(this.tttPlayers.values()),
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw
    };
  }

  async syncMatchState(exceptSocket = null) {
    await this.ctx.storage.put("gameState", {
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw,
      moveSequence: this.moveSequence,
      tttPlayers: Array.from(this.tttPlayers.entries())
    });
    this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() }, exceptSocket);
  }

  forwardSignalToTarget(senderSocket, senderId, data) {
    const payload = { ...data, from: senderId };
    if (typeof data.to === "string" && data.to.length > 0) {
      for (const targetSocket of this.ctx.getWebSockets(data.to)) {
        if (targetSocket !== senderSocket) {
          this.send(targetSocket, payload);
        }
      }
      return;
    }
    this.broadcast(payload, senderSocket);
  }

  async fetch(request) {
    await this.ready;
    const activeSockets = this.ctx.getWebSockets();

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({
        ok: true,
        service: "ONY GameRoom",
        players: activeSockets.length,
        maxPlayers: MAX_PLAYERS
      });
    }

    if (activeSockets.length >= MAX_PLAYERS) {
      return new Response("Sala cheia. Limite de 5 jogadores.", { status: 409 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    const playerId = crypto.randomUUID();
    const state = this.defaultPlayerState();
    const totalPlayers = activeSockets.length + 1;

    this.ctx.acceptWebSocket(server, [playerId]);
    this.updatePlayerState(server, playerId, state);

    this.send(server, {
      type: "welcome",
      id: playerId,
      serverTime: Date.now(),
      maxPlayers: MAX_PLAYERS,
      players: totalPlayers
    });

    for (const socket of activeSockets) {
      const attachment = socket.deserializeAttachment();
      if (!attachment?.playerId) continue;
      this.send(server, {
        type: "existingPlayer",
        id: attachment.playerId,
        ...(attachment.state || this.defaultPlayerState())
      });
    }

    this.broadcast(
      {
        type: "playerJoined",
        id: playerId,
        ...state,
        players: totalPlayers,
        maxPlayers: MAX_PLAYERS
      },
      server
    );

    await this.updateLobbyCount(totalPlayers);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    await this.ready;

    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    if (!data || typeof data.type !== "string") return;
    const playerId = socket.deserializeAttachment()?.playerId;
    if (!playerId) return;

    if (data.type === "ping") {
      this.send(socket, { type: "pong", t: data.t, serverTime: Date.now() });
      return;
    }

    if (data.type === "micState") {
      const active = Boolean(data.active);
      this.updatePlayerState(socket, playerId, { micActive: active });
      this.broadcast({ type: "micState", from: playerId, id: playerId, active }, socket);
      return;
    }

    if (SIGNAL_TYPES.has(data.type)) {
      this.forwardSignalToTarget(socket, playerId, data);
      return;
    }

    if (data.type === "quickMessage") {
      const rawText = typeof data.message === "string" ? data.message : typeof data.text === "string" ? data.text : "";
      const cleanMessage = rawText.trim().slice(0, 120);
      if (!cleanMessage) return;

      this.broadcast(
        { type: "quickMessage", id: playerId, from: playerId, senderId: playerId, message: cleanMessage },
        socket
      );
      return;
    }

    if (data.type === "move") {
      const [x, y, z, rotation] = [data.x, data.y, data.z, data.rotation].map(Number);
      const coords = [x, y, z, rotation];
      if (!coords.every(Number.isFinite) || coords.some((v) => Math.abs(v) > 1e5)) return;

      this.updatePlayerState(socket, playerId, { x, y, z, rotation });
      const clientTime = Number(data.t);
      const timestamp = Number.isFinite(clientTime) && Math.abs(Date.now() - clientTime) < 6e4 ? clientTime : Date.now();

      this.broadcast(
        {
          type: "playerMove",
          id: playerId,
          x,
          y,
          z,
          rotation,
          t: timestamp,
          seq: ++this.moveSequence,
          serverTime: Date.now()
        },
        socket
      );
      return;
    }

    if (data.type === "join-room") {
      const cleanName = typeof data.name === "string" ? data.name.trim().slice(0, 20) : "";
      if (!cleanName) {
        this.send(socket, { type: "join-error", error: "Nome inválido." });
        return;
      }
      if (this.tttPlayers.size >= 2 && !this.tttPlayers.has(playerId)) {
        this.send(socket, { type: "join-error", error: "A sala já está cheia." });
        return;
      }

      const usedMarks = new Set(Array.from(this.tttPlayers.values()).map((p) => p.mark));
      const mark = usedMarks.has("X") ? "O" : "X";
      const existingPlayerIds = Array.from(this.tttPlayers.keys()).filter((id) => id !== playerId);

      this.tttPlayers.set(playerId, { id: playerId, name: cleanName, mark });
      this.send(socket, { type: "joined-room", id: playerId, mark, existingPlayerIds });
      await this.syncMatchState();
      return;
    }

    if (data.type === "make-move") {
      const index = Number(data.index);
      const player = this.tttPlayers.get(playerId);
      if (!player || this.winner || this.draw || this.tttPlayers.size < 2) return;
      if (player.mark !== this.turn) return;
      if (!Number.isInteger(index) || index < 0 || index > 8 || this.board[index] !== null) return;

      this.board[index] = player.mark;
      this.evaluateBoard();
      if (!this.winner && !this.draw) {
        this.turn = this.turn === "X" ? "O" : "X";
      }
      await this.syncMatchState();
      return;
    }

    if (data.type === "reset-game") {
      if (!this.tttPlayers.has(playerId)) return;
      this.resetMatchState();
      await this.syncMatchState();
      return;
    }

    if (data.type === "leave-room") {
      await this.removePlayer(socket);
    }
  }

  async webSocketClose(socket) {
    await this.ready;
    await this.removePlayer(socket);
  }

  async webSocketError(socket) {
    await this.ready;
    await this.removePlayer(socket);
  }

  async removePlayer(socket) {
    const playerId = socket.deserializeAttachment()?.playerId;
    if (!playerId) return;

    this.playerStates.delete(playerId);
    this.tttPlayers.delete(playerId);
    this.resetMatchState();

    const remainingSockets = this.ctx.getWebSockets().filter((s) => s !== socket);
    const remaining = remainingSockets.length;
    this.broadcast({ type: "playerLeft", id: playerId, players: remaining }, socket);
    await this.syncMatchState(socket);
    await this.updateLobbyCount(remaining);
  }

  async updateLobbyCount(players) {
    try {
      const lobby = getLobbyStub(this.env);
      await lobby.fetch("https://lobby.internal/internal/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: this.ctx.id.name, players })
      });
    } catch {
      // Falha silenciosa ao notificar o lobby
    }
  }

  sendRaw(socket, rawMessage) {
    try {
      if (socket.readyState === 1) {
        socket.send(rawMessage);
      }
    } catch {
      // Socket fechado durante envio
    }
  }

  send(socket, data) {
    this.sendRaw(socket, JSON.stringify(data));
  }

  broadcast(data, exceptSocket = null) {
    const rawMessage = JSON.stringify(data);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== exceptSocket) {
        this.sendRaw(socket, rawMessage);
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = normalizePathname(url.pathname);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const lobby = getLobbyStub(env);

    if (pathname === "/ice-config" && request.method === "GET") {
      try {
        const force = url.searchParams.get("force") === "1";
        const accounts = await getMeteredAccounts(env, { force });
        const safeIndex = resolveAccountIndex(url, env, accounts.length);
        return formatIceConfigResponse(accounts, safeIndex);
      } catch (err) {
        return jsonCors({ error: err?.message || "Falha ao obter credenciais TURN." }, 502);
      }
    }

    if (pathname === "/ice-config/report-failure" && request.method === "POST") {
      try {
        const body = await readJson(request);
        const accounts = await getMeteredAccounts(env, { force: Boolean(body?.force) });
        activeRotationOffset = (activeRotationOffset + 1) % accounts.length;
        const safeIndex = resolveAccountIndex(url, env, accounts.length);

        return formatIceConfigResponse(accounts, safeIndex, {
          rotatedFrom: body?.accountLabel || body?.username || null,
          reason: body?.reason || "ice_failed"
        });
      } catch (err) {
        return jsonCors({ error: err?.message || "Falha ao rotacionar credenciais TURN." }, 502);
      }
    }

    if (pathname === "/ice-config/status" && request.method === "POST") {
      const body = await readJson(request);
      const username = typeof body?.username === "string" ? body.username.trim() : "";
      const dominio = typeof body?.dominio === "string" ? body.dominio.trim() : "";

      if (!username && !dominio) {
        return jsonCors({ error: "Informe username ou dominio." }, 400);
      }

      const patch = {};
      if (typeof body?.status === "string") patch.status = body.status.trim();
      if (typeof body?.reiniciaEm === "string") patch.reiniciaEm = body.reiniciaEm.trim();

      if (Object.keys(patch).length === 0) {
        return jsonCors({ error: "Informe status ou reiniciaEm para atualizar." }, 400);
      }

      try {
        const updated = await updatePastefyAccount(env, { username, dominio, patch });
        return jsonCors({
          ok: true,
          account: {
            dominio: updated.dominio,
            username: updated.username,
            status: updated.status,
            reiniciaEm: updated.reiniciaEm
          }
        });
      } catch (err) {
        return jsonCors({ error: err?.message || "Erro ao atualizar conta no Pastefy." }, 502);
      }
    }

    if (
      pathname === "/rooms/create" ||
      pathname === "/rooms/list" ||
      pathname === "/rooms/join" ||
      pathname === "/matchmaking/find"
    ) {
      const response = await lobby.fetch(
        new Request(`https://lobby.internal${pathname}${url.search}`, request)
      );
      return withCors(response);
    }

    if (pathname === "/game") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Use WebSocket.", { status: 400, headers: CORS_HEADERS });
      }

      const code = normalizeCode(url.searchParams.get("room"));
      if (!code) {
        return new Response("Código da sala obrigatório.", { status: 400 });
      }

      const requestedRegion = normalizeRegion(url.searchParams.get("region"));
      const roomResponse = await lobby.fetch(
        `https://lobby.internal/internal/room?code=${encodeURIComponent(code)}&region=${encodeURIComponent(requestedRegion)}`
      );
      if (!roomResponse.ok) {
        return new Response("Sala não encontrada.", { status: 404 });
      }

      const { room } = await roomResponse.json();
      if (url.searchParams.get("region") && requestedRegion !== room.region) {
        return new Response("A região não corresponde à sala.", { status: 400 });
      }

      const id = env.GAME_ROOM.idFromName(code);
      const locationHint = room.region === "EU" ? "weur" : "sam";
      return env.GAME_ROOM.get(id, { locationHint }).fetch(request);
    }

    if (pathname === "/health") {
      return jsonCors({
        ok: true,
        service: "ONY Multiplayer",
        regions: ["BR", "EU"],
        maxPlayers: MAX_PLAYERS
      });
    }

    return json({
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
