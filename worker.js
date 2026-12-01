import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 5;
const EMPTY_ROOM_GRACE_MS = 20000; // 20s de tolerância entre criar a sala e conectar o WebSocket
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEFAULT_PASTEFY_URL = "https://pastefy.app/DvqI7epF/raw";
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

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}

function normalizeRegion(value) {
  const region = String(value || "BR").trim().toUpperCase();
  return region === "EU" ? "EU" : "BR";
}

function makeRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length]).join("");
}

function safeRoomName(value) {
  return typeof value === "string" ? value.trim().slice(0, 32) : "";
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function extrairConteudoPastefy(textoRaw) {
  try {
    const parsed = JSON.parse(textoRaw);
    if (Array.isArray(parsed) && parsed[0]?.contents !== undefined) {
      return parsed[0].contents;
    }
    if (parsed && typeof parsed.contents === "string") {
      return parsed.contents;
    }
    return parsed;
  } catch {
    return textoRaw;
  }
}

function computeNextResetIso(account, nowMs = Date.now()) {
  if (account?.reiniciaEm) {
    const d = new Date(nowMs);
    const parsed = new Date(`${String(account.reiniciaEm).trim()}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > nowMs) {
      return parsed.toISOString().slice(0, 10);
    }
    const dayFromAccount = !Number.isNaN(parsed.getTime()) ? parsed.getUTCDate() : d.getUTCDate();
    const lastDayNextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
    const clampedDay = Math.min(Math.max(1, dayFromAccount), lastDayNextMonth);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, clampedDay)).toISOString().slice(0, 10);
  }

  const d = new Date(nowMs);
  const lastDayNextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
  const clampedDay = Math.min(Math.max(1, d.getUTCDate()), lastDayNextMonth);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, clampedDay)).toISOString().slice(0, 10);
}

function buildIceServersFromAccount(acc) {
  const host = String(acc.dominio || "global.relay.metered.ca")
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const turnHost = host.includes("relay.metered.ca") ? host : "global.relay.metered.ca";
  const user = String(acc.username || "").trim();
  const pass = String(acc.credential || acc.secretKey || "").trim();

  const servers = [
    { urls: "stun:stun.relay.metered.ca:80" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];

  if (user && pass) {
    servers.push(
      { urls: `turn:${turnHost}:80`, username: user, credential: pass },
      { urls: `turn:${turnHost}:80?transport=tcp`, username: user, credential: pass },
      { urls: `turn:${turnHost}:443`, username: user, credential: pass },
      { urls: `turns:${turnHost}:443?transport=tcp`, username: user, credential: pass }
    );
  }
  return servers;
}

async function fetchPastefyAccounts(env, forceRefresh = false) {
  const pastefyUrl = env?.PASTEFY_RAW_URL || DEFAULT_PASTEFY_URL;
  const fetchInit = forceRefresh
    ? { cache: "no-store" }
    : { cf: { cacheTtl: 60, cacheEverything: true } };

  const resp = await fetch(pastefyUrl, fetchInit);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ao buscar Pastefy`);
  }

  const rawText = await resp.text();
  const extraido = extrairConteudoPastefy(rawText);
  const payload = typeof extraido === "string" ? JSON.parse(extraido) : extraido;
  const list = Array.isArray(payload) ? payload : payload?.accounts;

  if (!Array.isArray(list)) {
    throw new Error("Lista de contas não encontrada no Pastefy");
  }

  return list.filter((a) => a && a.username && (a.credential || a.secretKey));
}

async function fetchMeteredUsage(acc) {
  if (!acc?.dominio || !acc?.secretKey) return null;
  const host = String(acc.dominio).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  try {
    const resp = await fetch(
      `https://${encodeURIComponent(host)}/api/v1/turn/current_usage?secretKey=${encodeURIComponent(acc.secretKey)}`,
      { cache: "no-store" }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const limitMb = Math.round((Number(data.quotaInGB) || 0.5) * 1000);
    const usedMb = Number(((Number(data.usageInGB) || 0) * 1000).toFixed(2));
    const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
    return {
      usedMb,
      remainingMb,
      limitMb,
      exhausted: remainingMb <= 5
    };
  } catch {
    return null;
  }
}

async function resolveIceConfiguration(env, { accountIndex = null, force = false } = {}) {
  const accounts = await fetchPastefyAccounts(env, force);
  if (!accounts.length) {
    throw new Error("Nenhuma conta TURN configurada no Pastefy");
  }

  const nowMs = Date.now();
  const evaluated = [];

  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    const nextReset = computeNextResetIso(acc, nowMs);
    const usage = await fetchMeteredUsage(acc);
    const limitMb = usage?.limitMb ?? 480;
    const usedMb = usage?.usedMb ?? 0;
    const remainingMb = usage?.remainingMb ?? limitMb;
    const exhausted = usage?.exhausted ?? String(acc.status || "").toLowerCase() === "unavailable";

    evaluated.push({
      index: i,
      acc,
      label: acc.dominio || `Conta_${i + 1}`,
      dominio: acc.dominio || "",
      username: acc.username,
      usedMb,
      remainingMb,
      limitMb,
      reiniciaEm: nextReset,
      exhausted
    });
  }

  let chosen = null;
  if (typeof accountIndex === "number" && accountIndex >= 0 && accountIndex < evaluated.length) {
    chosen = evaluated[accountIndex];
  } else {
    chosen =
      evaluated.find((item) => !item.exhausted && String(item.acc.status || "").toLowerCase() === "active") ||
      evaluated.find((item) => !item.exhausted) ||
      evaluated[0];
  }

  const d = new Date(nowMs);
  const nextMonthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  const daysRemaining = Math.max(1, Math.ceil((nextMonthStart - nowMs) / 86400000));

  return {
    ok: true,
    accountIndex: chosen.index,
    totalAccounts: evaluated.length,
    accountLabel: chosen.label,
    dominio: chosen.dominio,
    username: chosen.username,
    usedMb: chosen.usedMb,
    remainingMb: chosen.remainingMb,
    limitMb: chosen.limitMb,
    daysRemaining,
    reiniciaEm: chosen.reiniciaEm,
    exhausted: chosen.exhausted,
    iceServers: buildIceServersFromAccount(chosen.acc),
    accountsSummary: evaluated.map((item) => ({
      index: item.index,
      label: item.label,
      username: item.username,
      usedMb: item.usedMb,
      remainingMb: item.remainingMb,
      limitMb: item.limitMb,
      reiniciaEm: item.reiniciaEm,
      exhausted: item.exhausted
    }))
  };
}

export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const rooms = await ctx.storage.get("rooms");
      this.rooms = rooms && typeof rooms === "object" ? rooms : {};
    });
  }

  async pruneStaleRooms() {
    const now = Date.now();
    let changed = false;

    for (const [code, room] of Object.entries(this.rooms)) {
      if (!room || typeof room !== "object") {
        delete this.rooms[code];
        changed = true;
        continue;
      }

      const players = Number(room.players) || 0;
      const lastActivity = Number(room.updatedAt || room.createdAt || 0);

      if (players <= 0 && now - lastActivity > EMPTY_ROOM_GRACE_MS) {
        delete this.rooms[code];
        changed = true;
      }
    }

    if (changed) {
      await this.ctx.storage.put("rooms", this.rooms);
    }
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/internal/room" && request.method === "GET") {
      await this.pruneStaleRooms();
      const code = safeRoomName(url.searchParams.get("code")).toUpperCase();
      const room = this.rooms[code];
      return room ? json({ ok: true, room }) : json({ ok: false, error: "Sala não encontrada." }, 404);
    }

    if (url.pathname === "/internal/update" && request.method === "POST") {
      const body = await readJson(request);
      if (!body || typeof body.code !== "string") {
        return json({ error: "Dados inválidos." }, 400);
      }
      const code = body.code.toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return json({ error: "Sala não encontrada." }, 404);
      }
      const players = Number(body.players);
      room.players = Number.isFinite(players)
        ? Math.max(0, Math.min(MAX_PLAYERS, Math.floor(players)))
        : room.players;
      room.updatedAt = Date.now();

      if (room.players <= 0) {
        delete this.rooms[code];
      } else {
        room.status = room.players >= MAX_PLAYERS ? "full" : "waiting";
        this.rooms[code] = room;
      }

      await this.ctx.storage.put("rooms", this.rooms);
      return json({ ok: true });
    }

    if (url.pathname === "/rooms/create" && request.method === "POST") {
      await this.pruneStaleRooms();
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const name = safeRoomName(body?.name) || "Partida ONY";
      const code = await this.createRoom({ region, name });
      return json({ ok: true, code, room: this.rooms[code], maxPlayers: MAX_PLAYERS }, 201);
    }

    if (url.pathname === "/rooms/list" && request.method === "GET") {
      await this.pruneStaleRooms();
      const requestedRegion = url.searchParams.get("region");
      const region = requestedRegion ? normalizeRegion(requestedRegion) : null;
      const rooms = Object.values(this.rooms)
        .filter(
          (room) =>
            room.players > 0 &&
            room.players < MAX_PLAYERS &&
            (!region || room.region === region)
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return json({ ok: true, rooms, maxPlayers: MAX_PLAYERS });
    }

    if (url.pathname === "/rooms/join" && request.method === "POST") {
      await this.pruneStaleRooms();
      const body = await readJson(request);
      const code = safeRoomName(body?.code).toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return json({ ok: false, error: "Código de sala inválido." }, 404);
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

    if (url.pathname === "/matchmaking/find" && request.method === "POST") {
      await this.pruneStaleRooms();
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const available = Object.values(this.rooms)
        .filter(
          (room) =>
            room.region === region &&
            room.players > 0 &&
            room.players < MAX_PLAYERS
        )
        .sort((a, b) => a.players - b.players || b.updatedAt - a.updatedAt)[0];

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
      return json({ ok: true, code, region, players: 0, maxPlayers: MAX_PLAYERS, created: true }, 201);
    }

    return json({ error: "Rota do LobbyManager não encontrada." }, 404);
  }

  async createRoom({ region, name }) {
    let code;
    do {
      code = makeRoomCode();
    } while (this.rooms[code]);
    this.rooms[code] = {
      code,
      name,
      region,
      players: 0,
      maxPlayers: MAX_PLAYERS,
      status: "waiting",
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    await this.ctx.storage.put("rooms", this.rooms);
    return code;
  }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.moveSequence = 0;
    this.playerStates = new Map();
    this.tttPlayers = new Map();
    this.board = Array(9).fill(null);
    this.turn = "X";
    this.winner = null;
    this.draw = false;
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
          this.playerStates.set(
            attachment.playerId,
            attachment.state || this.defaultPlayerState()
          );
        }
      }
    });
  }

  defaultPlayerState() {
    return { x: 0, y: 0, z: 0, rotation: 0, micActive: false };
  }

  getActiveSockets(excludeSocket = null) {
    return this.ctx
      .getWebSockets()
      .filter((s) => s !== excludeSocket && s.readyState === 1);
  }

  async fetch(request) {
    await this.ready;
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      const aliveCount = this.getActiveSockets().length;
      await this.updateLobbyCount(aliveCount);
      return json({
        ok: true,
        service: "ONY GameRoom",
        players: aliveCount,
        maxPlayers: MAX_PLAYERS
      });
    }

    const activeSockets = this.getActiveSockets();
    if (activeSockets.length >= MAX_PLAYERS) {
      return new Response("Sala cheia. Limite de 5 jogadores.", { status: 409 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const playerId = crypto.randomUUID();
    const state = this.defaultPlayerState();

    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId, state });
    this.playerStates.set(playerId, state);

    const totalPlayers = activeSockets.length + 1;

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
      const existingState = attachment.state || this.defaultPlayerState();
      this.send(server, { type: "existingPlayer", id: attachment.playerId, ...existingState });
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

  async getRoomSnapshot() {
    return {
      players: Array.from(this.tttPlayers.values()),
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw
    };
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

  async persistGameState() {
    await this.ctx.storage.put("gameState", {
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw,
      moveSequence: this.moveSequence,
      tttPlayers: Array.from(this.tttPlayers.entries())
    });
  }

  resetMatchIfNeeded() {
    this.board = Array(9).fill(null);
    this.turn = "X";
    this.winner = null;
    this.draw = false;
  }

  forwardSignalToTarget(senderSocket, senderId, data) {
    const payload = { ...data, from: senderId };
    if (typeof data.to === "string" && data.to.length > 0) {
      const targets = this.ctx.getWebSockets(data.to);
      for (const targetSocket of targets) {
        if (targetSocket !== senderSocket) {
          this.send(targetSocket, payload);
        }
      }
    } else {
      this.broadcast(payload, senderSocket);
    }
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

    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;
    if (!playerId) return;

    if (data.type === "ping") {
      this.send(socket, { type: "pong", t: data.t, serverTime: Date.now() });
      return;
    }

    if (data.type === "micState") {
      const active = Boolean(data.active);
      const state = this.playerStates.get(playerId) || this.defaultPlayerState();
      state.micActive = active;
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });
      this.broadcast({ type: "micState", from: playerId, id: playerId, active }, socket);
      return;
    }

    if (
      data.type === "webrtcSignal" ||
      data.type === "rtc-offer" ||
      data.type === "rtc-answer" ||
      data.type === "rtc-ice"
    ) {
      this.forwardSignalToTarget(socket, playerId, data);
      return;
    }

    if (data.type === "quickMessage") {
      const rawText =
        typeof data.message === "string"
          ? data.message
          : typeof data.text === "string"
          ? data.text
          : "";
      const cleanMessage = rawText.trim().slice(0, 120);
      if (!cleanMessage) return;
      this.broadcast(
        {
          type: "quickMessage",
          id: playerId,
          from: playerId,
          senderId: playerId,
          message: cleanMessage
        },
        socket
      );
      return;
    }

    if (data.type === "move") {
      const x = Number(data.x);
      const y = Number(data.y);
      const z = Number(data.z);
      const rotation = Number(data.rotation);
      if (![x, y, z, rotation].every(Number.isFinite)) return;
      if ([x, y, z, rotation].some((value) => Math.abs(value) > 1e5)) return;

      const previous = this.playerStates.get(playerId) || this.defaultPlayerState();
      const state = { x, y, z, rotation, micActive: previous.micActive };
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });

      const clientTime = Number(data.t);
      const timestamp =
        Number.isFinite(clientTime) && Math.abs(Date.now() - clientTime) < 6e4
          ? clientTime
          : Date.now();
      const sequence = ++this.moveSequence;

      this.broadcast(
        {
          type: "playerMove",
          id: playerId,
          x,
          y,
          z,
          rotation,
          t: timestamp,
          seq: sequence,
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
      const usedMarks = new Set(Array.from(this.tttPlayers.values()).map((player) => player.mark));
      const mark = usedMarks.has("X") ? "O" : "X";
      const existingPlayerIds = Array.from(this.tttPlayers.keys()).filter((id) => id !== playerId);
      this.tttPlayers.set(playerId, { id: playerId, name: cleanName, mark });
      await this.persistGameState();
      this.send(socket, { type: "joined-room", id: playerId, mark, existingPlayerIds });
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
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
      await this.persistGameState();
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
      return;
    }

    if (data.type === "reset-game") {
      if (!this.tttPlayers.has(playerId)) return;
      this.resetMatchIfNeeded();
      await this.persistGameState();
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() });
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
    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;

    if (playerId) {
      this.playerStates.delete(playerId);
      this.tttPlayers.delete(playerId);
      this.resetMatchIfNeeded();
      await this.persistGameState();
    }

    const remaining = this.getActiveSockets(socket).length;

    if (playerId && remaining > 0) {
      this.broadcast({ type: "playerLeft", id: playerId, players: remaining }, socket);
      this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() }, socket);
    }

    await this.updateLobbyCount(remaining);
  }

  async updateLobbyCount(players) {
    try {
      const lobbyId = this.env.LOBBY_MANAGER.idFromName("global-lobby");
      const lobby = this.env.LOBBY_MANAGER.get(lobbyId);
      await lobby.fetch("https://lobby.internal/internal/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: this.ctx.id.name, players })
      });
    } catch {}
  }

  send(socket, data) {
    try {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(data));
      }
    } catch {}
  }

  broadcast(data, exceptSocket = null) {
    const message = JSON.stringify(data);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exceptSocket) continue;
      try {
        if (socket.readyState === 1) {
          socket.send(message);
        }
      } catch {}
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/ice-config" && request.method === "GET") {
      try {
        const force = url.searchParams.get("force") === "1";
        const idxParam = url.searchParams.get("accountIndex");
        const accountIndex = idxParam !== null && idxParam !== "" ? Number(idxParam) : null;
        const cfg = await resolveIceConfiguration(env, { accountIndex, force });
        return json(cfg, 200, cors);
      } catch (err) {
        return json({ ok: false, error: err.message || "Falha ao obter ICE config" }, 502, cors);
      }
    }

    if (url.pathname === "/ice-config/usage" && request.method === "GET") {
      try {
        const cfg = await resolveIceConfiguration(env, { force: true });
        return json({
          ok: true,
          activeIndex: cfg.accountIndex,
          accountLabel: cfg.accountLabel,
          usedMb: cfg.usedMb,
          remainingMb: cfg.remainingMb,
          limitMb: cfg.limitMb,
          daysRemaining: cfg.daysRemaining,
          reiniciaEm: cfg.reiniciaEm,
          accountsSummary: cfg.accountsSummary
        }, 200, cors);
      } catch (err) {
        return json({ ok: false, error: err.message || "Falha ao consultar uso TURN" }, 502, cors);
      }
    }

    if (url.pathname === "/ice-config/report-failure" && request.method === "POST") {
      try {
        const body = await readJson(request);
        const accounts = await fetchPastefyAccounts(env, false);
        const failedIdx = Math.max(
          0,
          accounts.findIndex(
            (a) =>
              a.username === body?.username ||
              (body?.accountLabel && a.dominio === body.accountLabel)
          )
        );
        const nextIdx = accounts.length > 1 ? (failedIdx + 1) % accounts.length : 0;
        const cfg = await resolveIceConfiguration(env, { accountIndex: nextIdx, force: false });
        return json(cfg, 200, cors);
      } catch (err) {
        return json({ ok: false, error: err.message || "Falha ao rotacionar conta TURN" }, 502, cors);
      }
    }

    const lobbyId = env.LOBBY_MANAGER.idFromName("global-lobby");
    const lobby = env.LOBBY_MANAGER.get(lobbyId);

    if (
      url.pathname === "/rooms/create" ||
      url.pathname === "/rooms/list" ||
      url.pathname === "/rooms/join" ||
      url.pathname === "/matchmaking/find"
    ) {
      const response = await lobby.fetch(
        new Request(`https://lobby.internal${url.pathname}${url.search}`, request)
      );
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    }

    if (url.pathname === "/game") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Use WebSocket.", { status: 400, headers: cors });
      }
      const code = safeRoomName(url.searchParams.get("room")).toUpperCase();
      if (!code) {
        return new Response("Código da sala obrigatório.", { status: 400 });
      }
      const roomResponse = await lobby.fetch(
        `https://lobby.internal/internal/room?code=${encodeURIComponent(code)}`
      );
      if (!roomResponse.ok) {
        return new Response("Sala não encontrada.", { status: 404 });
      }
      const { room } = await roomResponse.json();
      const requestedRegion = url.searchParams.get("region");
      if (requestedRegion && normalizeRegion(requestedRegion) !== room.region) {
        return new Response("A região não corresponde à sala.", { status: 400 });
      }
      const id = env.GAME_ROOM.idFromName(code);
      const locationHint = room.region === "EU" ? "weur" : "sam";
      const gameRoom = env.GAME_ROOM.get(id, { locationHint });
      return gameRoom.fetch(request);
    }

    if (url.pathname === "/health") {
      return json(
        { ok: true, service: "ONY Multiplayer", regions: ["BR", "EU"], maxPlayers: MAX_PLAYERS },
        200,
        cors
      );
    }

    return json(
      {
        ok: true,
        service: "ONY Multiplayer Server",
        endpoints: [
          "GET /ice-config",
          "GET /ice-config/usage",
          "POST /ice-config/report-failure",
          "POST /rooms/create",
          "GET /rooms/list?region=BR",
          "POST /rooms/join",
          "POST /matchmaking/find",
          "GET /game?room=CODIGO",
          "GET /health"
        ]
      },
      200,
      cors
    );
  }
};
