import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 5;
const EMPTY_ROOM_TTL_MS = 20000;
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6]
];

const PASTEFY_ACCOUNTS_URL = "https://pastefy.app/DvqI7epF/raw";
const DEFAULT_TURN_LIMIT_MB = 480;
const BYTES_PER_MB = 1024 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400"
};

let accountsCache = { items: null, expiresAt: 0, url: "" };

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

const normalizeRegion = (v) => (String(v || "BR").trim().toUpperCase() === "EU" ? "EU" : "BR");
const safeRoomName = (v) => (typeof v === "string" ? v.trim().slice(0, 32) : "");

function shouldForceReload(url, body = null) {
  const qReload = String(url?.searchParams?.get("reload") || "").trim().toLowerCase();
  const qRefresh = String(url?.searchParams?.get("refresh") || "").trim().toLowerCase();
  const bodyReload = Boolean(
    body && (body.reload === true || body.refresh === true || body.reload === 1 || body.refresh === 1)
  );
  return bodyReload || ["1", "true", "yes"].includes(qReload) || ["1", "true", "yes"].includes(qRefresh);
}

function makeRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => ROOM_CODE_CHARS[b % ROOM_CODE_CHARS.length]).join("");
}

function parseJsonSafe(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

function extractPayload(url, rawText) {
  const parsed = parseJsonSafe(rawText);
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {};
  for (const [k, v] of url.searchParams.entries()) {
    if (obj[k] === undefined) obj[k] = v;
  }
  return obj;
}

function extractRawArray(input, depth = 0) {
  if (depth > 4 || input == null) return null;
  if (Array.isArray(input)) {
    if (input.length === 1 && input[0] && typeof input[0] === "object" && ("contents" in input[0] || "content" in input[0])) {
      return extractRawArray(input[0].contents ?? input[0].content, depth + 1);
    }
    return input;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      return extractRawArray(JSON.parse(trimmed), depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof input === "object") {
    if (Array.isArray(input.accounts)) return input.accounts;
    if (Array.isArray(input.items)) return input.items;
    if (typeof input.contents === "string") return extractRawArray(input.contents, depth + 1);
    if (typeof input.content === "string") return extractRawArray(input.content, depth + 1);
    if (input.paste && typeof input.paste === "object") {
      return extractRawArray(input.paste.contents ?? input.paste.content ?? input.paste.accounts, depth + 1);
    }
  }
  return null;
}

function parsePastefyList(rawText) {
  const rawList = extractRawArray(rawText);
  if (!Array.isArray(rawList) || !rawList.length) {
    throw new Error("Lista de contas inválida no JSON do Pastefy");
  }

  const todayIso = new Date().toISOString().slice(0, 10);

  const normalized = rawList
    .map((item, idx) => {
      const rawStatus = String(item?.status || "active").trim().toLowerCase();
      const reiniciaEm = String(item?.reiniciaEm || "").trim();
      const resetReached = rawStatus === "unavailable" && reiniciaEm && todayIso >= reiniciaEm;
      const effectiveStatus = resetReached ? "active" : rawStatus;

      const rawDomain = String(item?.dominio || "").trim();
      const dominio = rawDomain
        ? (rawDomain.includes(".") ? rawDomain : `${rawDomain}.metered.live`)
        : "";

      return {
        label: String(item?.acc_t || (dominio ? dominio.replace(/\.metered\.live$/i, "") : `Conta_${idx + 1}`)).trim(),
        dominio,
        secretKey: String(item?.secretKey || "").trim(),
        username: String(item?.username || "").trim(),
        credential: String(item?.credential || "").trim(),
        status: effectiveStatus,
        reiniciaEm
      };
    })
    .filter((acc) => acc.username && acc.credential);

  if (!normalized.length) {
    throw new Error("Nenhuma conta válida encontrada no JSON do Pastefy");
  }

  const activeOnly = normalized.filter((acc) => acc.status === "active");
  return activeOnly.length ? activeOnly : normalized;
}

async function getMeteredAccounts(env, forceReload = false) {
  const now = Date.now();
  const url = String(env?.METERED_ACCOUNTS_URL || PASTEFY_ACCOUNTS_URL).trim();

  if (!forceReload && accountsCache.items?.length && accountsCache.url === url && now < accountsCache.expiresAt) {
    return accountsCache.items;
  }

  const ttlMs = Math.max(30, Number(env?.METERED_CACHE_SECONDS || 300) || 300) * 1000;

  try {
    const fetchOpts = forceReload
      ? {
          headers: { Accept: "application/json, text/plain;q=0.9", "Cache-Control": "no-cache" },
          cache: "no-store"
        }
      : {
          headers: { Accept: "application/json, text/plain;q=0.9" }
        };

    const resp = await fetch(url, fetchOpts);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ao buscar Pastefy`);
    const parsed = parsePastefyList(await resp.text());
    accountsCache = { items: parsed, expiresAt: now + ttlMs, url };
    return parsed;
  } catch (err) {
    if (!forceReload && accountsCache.items?.length && accountsCache.url === url) {
      return accountsCache.items;
    }
    throw new Error(err?.message || "Falha ao obter lista do Pastefy");
  }
}

function buildIceServersForAccount({ username, credential }) {
  return [
    { urls: "stun:stun.relay.metered.ca:80" },
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "turn:global.relay.metered.ca:80", username, credential },
    { urls: "turn:global.relay.metered.ca:80?transport=tcp", username, credential },
    { urls: "turn:global.relay.metered.ca:443", username, credential },
    { urls: "turns:global.relay.metered.ca:443?transport=tcp", username, credential }
  ];
}

function getCycleInfo(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const cycleKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const nextMonthStartUtc = Date.UTC(year, month + 1, 1, 0, 0, 0, 0);
  const daysRemaining = Math.max(1, Math.ceil((nextMonthStartUtc - nowMs) / 86400000));
  return { cycleKey, daysRemaining };
}

async function fetchRealMeteredUsage(account, forceReload = false) {
  const secretKey = String(account?.secretKey || "").trim();
  const dominio = String(account?.dominio || "").trim();
  if (!secretKey || !dominio) return null;

  const host = dominio.includes(".") ? dominio : `${dominio}.metered.live`;

  try {
    const resp = await fetch(
      `https://${encodeURIComponent(host)}/api/v1/turn/current_usage?secretKey=${encodeURIComponent(secretKey)}`,
      forceReload ? { cache: "no-store" } : undefined
    );
    if (!resp.ok) return null;

    const data = await resp.json();
    const limitMb = Math.round((Number(data.quotaInGB) || 0.5) * 1000);
    const usedMb = Number(((Number(data.usageInGB) || 0) * 1000).toFixed(2));
    const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
    return { usedMb, remainingMb, limitMb, exhausted: remainingMb <= 5 };
  } catch {
    return null;
  }
}

export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const [rooms, turnQuota] = await Promise.all([
        ctx.storage.get("rooms"),
        ctx.storage.get("turnQuota")
      ]);
      this.rooms = rooms && typeof rooms === "object" ? rooms : {};
      this.turnQuota = turnQuota && typeof turnQuota === "object"
        ? turnQuota
        : { cycleKey: "", activeIndex: 0, accounts: {} };
    });
  }

  async pruneStaleRooms() {
    const now = Date.now();
    let changed = false;
    for (const [code, room] of Object.entries(this.rooms)) {
      if (!room || (room.players <= 0 && now - (room.updatedAt || room.createdAt || 0) > EMPTY_ROOM_TTL_MS)) {
        delete this.rooms[code];
        changed = true;
      }
    }
    if (changed) {
      await this.ctx.storage.put("rooms", this.rooms);
    }
  }

  ensureTurnCycle(accounts, env, forceSync = false) {
    const { cycleKey, daysRemaining } = getCycleInfo();
    const limitMb = Math.max(50, Number(env?.TURN_QUOTA_LIMIT_MB || DEFAULT_TURN_LIMIT_MB) || DEFAULT_TURN_LIMIT_MB);

    if (this.turnQuota.cycleKey !== cycleKey) {
      this.turnQuota = { cycleKey, activeIndex: 0, accounts: {} };
    }

    accounts.forEach((acc, i) => {
      const label = acc.label || `Conta_${i + 1}`;
      const existing = this.turnQuota.accounts[acc.username];
      if (!existing) {
        this.turnQuota.accounts[acc.username] = { label, bytesUsed: 0, exhausted: false, failures: 0, updatedAt: Date.now() };
      } else {
        this.turnQuota.accounts[acc.username] = {
          ...existing,
          label,
          ...(forceSync && acc.status === "active" ? { exhausted: false, failures: 0 } : {})
        };
      }
    });

    let safeIdx = Math.max(0, Number(this.turnQuota.activeIndex) || 0) % accounts.length;
    if (this.turnQuota.accounts[accounts[safeIdx].username]?.exhausted) {
      const nextAvailable = accounts.findIndex((a) => !this.turnQuota.accounts[a.username]?.exhausted);
      if (nextAvailable !== -1) {
        safeIdx = nextAvailable;
        this.turnQuota.activeIndex = safeIdx;
      }
    }

    return { safeIdx, limitMb, daysRemaining };
  }

  accountQuotaView(rec, limitMb) {
    const usedMb = Number(((rec?.bytesUsed || 0) / BYTES_PER_MB).toFixed(2));
    const remainingMb = Math.max(0, Number((limitMb - usedMb).toFixed(2)));
    return { usedMb, remainingMb, limitMb, exhausted: Boolean(rec?.exhausted) };
  }

  async createRoom({ region, name }) {
    await this.pruneStaleRooms();
    let code;
    do { code = makeRoomCode(); } while (this.rooms[code]);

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
    await this.ctx.storage.put("rooms", this.rooms);
    return code;
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const rawText = request.method !== "GET" && request.method !== "HEAD" ? await request.text() : "";
    const body = extractPayload(url, rawText);
    const forceReload = shouldForceReload(url, body);

    if (url.pathname === "/internal/ice-config" || url.pathname === "/internal/ice-config/reload") {
      try {
        const reloadNow = forceReload || url.pathname.endsWith("/reload");
        const accounts = await getMeteredAccounts(this.env, reloadNow);
        const { safeIdx, limitMb, daysRemaining } = this.ensureTurnCycle(accounts, this.env, reloadNow);
        const rawIdx = url.searchParams.get("account");
        const forceRefresh = url.searchParams.get("force") === "1";

        let chosenIdx = safeIdx;
        if (rawIdx !== null && rawIdx !== "") {
          chosenIdx = Math.max(0, Number(rawIdx) || 0) % accounts.length;
        } else if (forceRefresh && this.turnQuota.accounts[accounts[safeIdx].username]?.exhausted) {
          const nextIdx = accounts.findIndex((a) => !this.turnQuota.accounts[a.username]?.exhausted);
          if (nextIdx !== -1) {
            chosenIdx = nextIdx;
            this.turnQuota.activeIndex = nextIdx;
          }
        }

        await this.ctx.storage.put("turnQuota", this.turnQuota);
        const selected = accounts[chosenIdx];
        const rec = this.turnQuota.accounts[selected.username];

        return json({
          ok: true,
          reloaded: reloadNow,
          accountIndex: chosenIdx,
          totalAccounts: accounts.length,
          accountLabel: selected.label,
          dominio: selected.dominio,
          username: selected.username,
          status: selected.status,
          reiniciaEm: selected.reiniciaEm,
          daysRemaining,
          ...this.accountQuotaView(rec, limitMb),
          iceServers: buildIceServersForAccount(selected)
        });
      } catch (err) {
        return json({ ok: false, error: err?.message || "Falha ao obter contas do Pastefy" }, 502);
      }
    }

    if (url.pathname === "/internal/ice-config/report-failure") {
      try {
        const accounts = await getMeteredAccounts(this.env, forceReload);
        const { safeIdx, limitMb, daysRemaining } = this.ensureTurnCycle(accounts, this.env, forceReload);

        const reportedUser = String(body?.username || accounts[safeIdx].username || "").trim();
        const reason = String(body?.reason || "ice_failed").slice(0, 80);
        const force = Boolean(body?.force);

        let failedIdx = accounts.findIndex((a) => a.username === reportedUser);
        if (failedIdx === -1) failedIdx = safeIdx;

        const failedAcc = accounts[failedIdx];
        const failedRec = this.turnQuota.accounts[failedAcc.username];
        failedRec.failures = (Number(failedRec.failures) || 0) + 1;
        failedRec.lastReason = reason;
        failedRec.updatedAt = Date.now();

        const shouldMarkExhausted = force || failedRec.failures >= 2 || /quota|limit|401|407|exhaust/i.test(reason);
        if (shouldMarkExhausted) failedRec.exhausted = true;

        let nextIdx = (failedIdx + 1) % accounts.length;
        for (let offset = 1; offset <= accounts.length; offset++) {
          const candidateIdx = (failedIdx + offset) % accounts.length;
          if (!this.turnQuota.accounts[accounts[candidateIdx].username]?.exhausted) {
            nextIdx = candidateIdx;
            break;
          }
        }

        if (accounts.every((a) => this.turnQuota.accounts[a.username]?.exhausted)) {
          for (const a of accounts) {
            this.turnQuota.accounts[a.username].exhausted = false;
            this.turnQuota.accounts[a.username].failures = 0;
          }
          nextIdx = (failedIdx + 1) % accounts.length;
        }

        this.turnQuota.activeIndex = nextIdx;
        await this.ctx.storage.put("turnQuota", this.turnQuota);

        const nextAcc = accounts[nextIdx];
        const nextRec = this.turnQuota.accounts[nextAcc.username];

        return json({
          ok: true,
          reloaded: forceReload,
          markedExhausted: shouldMarkExhausted,
          accountIndex: nextIdx,
          totalAccounts: accounts.length,
          nextUsername: nextAcc.username,
          nextAccountLabel: nextAcc.label,
          accountLabel: nextAcc.label,
          dominio: nextAcc.dominio,
          status: nextAcc.status,
          reiniciaEm: nextAcc.reiniciaEm,
          daysRemaining,
          ...this.accountQuotaView(nextRec, limitMb),
          iceServers: buildIceServersForAccount(nextAcc)
        });
      } catch (err) {
        return json({ ok: false, error: err?.message || "Falha ao rotacionar conta do Pastefy" }, 502);
      }
    }

    if (url.pathname === "/internal/ice-config/usage") {
      try {
        const accounts = await getMeteredAccounts(this.env, forceReload);
        const { safeIdx, limitMb, daysRemaining } = this.ensureTurnCycle(accounts, this.env, forceReload);

        const targetUser = String(body?.username || accounts[safeIdx].username || "").trim();
        const deltaBytes = Math.max(0, Number(body?.bytes) || 0);

        let targetIdx = accounts.findIndex((a) => a.username === targetUser);
        if (targetIdx === -1) targetIdx = safeIdx;

        const targetAcc = accounts[targetIdx];
        const rec = this.turnQuota.accounts[targetAcc.username];
        rec.bytesUsed = (Number(rec.bytesUsed) || 0) + deltaBytes;
        rec.updatedAt = Date.now();

        if (rec.bytesUsed >= limitMb * BYTES_PER_MB) {
          rec.exhausted = true;
          const nextAvailable = accounts.findIndex(
            (a) => !this.turnQuota.accounts[a.username]?.exhausted && a.username !== targetAcc.username
          );
          if (nextAvailable !== -1) this.turnQuota.activeIndex = nextAvailable;
        }

        await this.ctx.storage.put("turnQuota", this.turnQuota);

        return json({
          ok: true,
          username: targetAcc.username,
          accountLabel: rec.label,
          daysRemaining,
          ...this.accountQuotaView(rec, limitMb)
        });
      } catch (err) {
        return json({ ok: false, error: err?.message || "Falha ao registrar uso" }, 502);
      }
    }

    if (url.pathname === "/internal/room" && request.method === "GET") {
      const room = this.rooms[safeRoomName(url.searchParams.get("code")).toUpperCase()];
      return room ? json({ ok: true, room }) : json({ ok: false, error: "Sala não encontrada." }, 404);
    }

    if (url.pathname === "/internal/update") {
      if (!body || typeof body.code !== "string") return json({ error: "Dados inválidos." }, 400);
      const code = body.code.toUpperCase();
      const room = this.rooms[code];
      if (!room) return json({ error: "Sala não encontrada." }, 404);

      const players = Number(body.players);
      room.players = Number.isFinite(players) ? Math.max(0, Math.min(MAX_PLAYERS, Math.floor(players))) : room.players;
      room.updatedAt = Date.now();

      if (room.players === 0) delete this.rooms[code];
      else room.status = room.players >= MAX_PLAYERS ? "full" : "waiting";

      await this.ctx.storage.put("rooms", this.rooms);
      return json({ ok: true });
    }

    if (url.pathname === "/rooms/create") {
      const code = await this.createRoom({
        region: normalizeRegion(body?.region),
        name: safeRoomName(body?.name) || "Partida ONY"
      });
      return json({ ok: true, code, room: this.rooms[code], maxPlayers: MAX_PLAYERS }, 201);
    }

    if (url.pathname === "/rooms/list") {
      await this.pruneStaleRooms();
      const reqRegion = body?.region || url.searchParams.get("region");
      const region = reqRegion ? normalizeRegion(reqRegion) : null;
      const rooms = Object.values(this.rooms)
        .filter((r) => r.players > 0 && r.players < MAX_PLAYERS && (!region || r.region === region))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return json({ ok: true, rooms, maxPlayers: MAX_PLAYERS });
    }

    if (url.pathname === "/rooms/join") {
      const code = safeRoomName(body?.code).toUpperCase();
      const room = this.rooms[code];
      if (!room) return json({ ok: false, error: "Código de sala inválido." }, 404);
      if (room.players >= MAX_PLAYERS) return json({ ok: false, error: "Esta sala está cheia." }, 409);
      return json({
        ok: true,
        code,
        region: room.region,
        roomName: room.name,
        players: room.players,
        maxPlayers: MAX_PLAYERS
      });
    }

    if (url.pathname === "/matchmaking/find") {
      await this.pruneStaleRooms();
      const region = normalizeRegion(body?.region);
      const available = Object.values(this.rooms)
        .filter((r) => r.region === region && r.players > 0 && r.players < MAX_PLAYERS)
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
          this.playerStates.set(attachment.playerId, attachment.state || this.defaultPlayerState());
        }
      }
    });
  }

  defaultPlayerState() {
    return { x: 0, y: 0, z: 0, rotation: 0, micActive: false };
  }

  resetBoard() {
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
    if (this.board.every((cell) => cell !== null)) this.draw = true;
  }

  getSnapshot() {
    return {
      players: Array.from(this.tttPlayers.values()),
      board: this.board,
      turn: this.turn,
      winner: this.winner,
      draw: this.draw
    };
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

  async fetch(request) {
    await this.ready;
    const activeSockets = this.ctx.getWebSockets();

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ ok: true, service: "ONY GameRoom", players: activeSockets.length, maxPlayers: MAX_PLAYERS });
    }
    if (activeSockets.length >= MAX_PLAYERS) {
      return new Response("Sala cheia. Limite de 5 jogadores.", { status: 409, headers: CORS_HEADERS });
    }

    const [client, server] = Object.values(new WebSocketPair());
    const playerId = crypto.randomUUID();
    const state = this.defaultPlayerState();
    const total = activeSockets.length + 1;

    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId, state });
    this.playerStates.set(playerId, state);

    this.send(server, { type: "welcome", id: playerId, serverTime: Date.now(), maxPlayers: MAX_PLAYERS, players: total });

    for (const socket of activeSockets) {
      const att = socket.deserializeAttachment();
      if (att?.playerId) {
        this.send(server, { type: "existingPlayer", id: att.playerId, ...(att.state || this.defaultPlayerState()) });
      }
    }

    this.broadcast({ type: "playerJoined", id: playerId, ...state, players: total, maxPlayers: MAX_PLAYERS }, server);
    await this.updateLobbyCount(total);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    await this.ready;
    let data;
    try { data = JSON.parse(message); } catch { return; }

    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;
    if (!data?.type || !playerId) return;

    if (data.type === "ping") return this.send(socket, { type: "pong", t: data.t, serverTime: Date.now() });

    if (data.type === "micState") {
      const active = Boolean(data.active);
      const state = { ...(this.playerStates.get(playerId) || this.defaultPlayerState()), micActive: active };
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });
      return this.broadcast({ type: "micState", from: playerId, id: playerId, active }, socket);
    }

    if (["webrtcSignal", "rtc-offer", "rtc-answer", "rtc-ice"].includes(data.type)) {
      const payload = { ...data, from: playerId };
      if (typeof data.to === "string" && data.to) {
        for (const target of this.ctx.getWebSockets(data.to)) {
          if (target !== socket) this.send(target, payload);
        }
      } else {
        this.broadcast(payload, socket);
      }
      return;
    }

    if (data.type === "quickMessage") {
      const cleanMessage = String(data.message ?? data.text ?? "").trim().slice(0, 120);
      if (cleanMessage) {
        this.broadcast({ type: "quickMessage", id: playerId, from: playerId, senderId: playerId, message: cleanMessage }, socket);
      }
      return;
    }

    if (data.type === "move") {
      const [x, y, z, rotation] = [Number(data.x), Number(data.y), Number(data.z), Number(data.rotation)];
      if (![x, y, z, rotation].every(Number.isFinite) || [x, y, z, rotation].some((v) => Math.abs(v) > 1e5)) return;

      const prev = this.playerStates.get(playerId) || this.defaultPlayerState();
      const state = { x, y, z, rotation, micActive: prev.micActive };
      this.playerStates.set(playerId, state);
      socket.serializeAttachment({ playerId, state });

      const clientTime = Number(data.t);
      const t = Number.isFinite(clientTime) && Math.abs(Date.now() - clientTime) < 6e4 ? clientTime : Date.now();
      this.broadcast({
        type: "playerMove",
        id: playerId,
        x, y, z, rotation,
        t,
        seq: ++this.moveSequence,
        serverTime: Date.now()
      }, socket);
      return;
    }

    if (data.type === "join-room") {
      const cleanName = typeof data.name === "string" ? data.name.trim().slice(0, 20) : "";
      if (!cleanName) return this.send(socket, { type: "join-error", error: "Nome inválido." });
      if (this.tttPlayers.size >= 2 && !this.tttPlayers.has(playerId)) {
        return this.send(socket, { type: "join-error", error: "A sala já está cheia." });
      }
      const usedMarks = new Set(Array.from(this.tttPlayers.values()).map((p) => p.mark));
      const mark = usedMarks.has("X") ? "O" : "X";
      const existingPlayerIds = Array.from(this.tttPlayers.keys()).filter((id) => id !== playerId);

      this.tttPlayers.set(playerId, { id: playerId, name: cleanName, mark });
      await this.persistGameState();
      this.send(socket, { type: "joined-room", id: playerId, mark, existingPlayerIds });
      this.broadcast({ type: "room-state", state: this.getSnapshot() });
      return;
    }

    if (data.type === "make-move") {
      const index = Number(data.index);
      const player = this.tttPlayers.get(playerId);
      if (!player || this.winner || this.draw || this.tttPlayers.size < 2) return;
      if (player.mark !== this.turn || !Number.isInteger(index) || index < 0 || index > 8 || this.board[index] !== null) return;

      this.board[index] = player.mark;
      this.evaluateBoard();
      if (!this.winner && !this.draw) this.turn = this.turn === "X" ? "O" : "X";
      await this.persistGameState();
      this.broadcast({ type: "room-state", state: this.getSnapshot() });
      return;
    }

    if (data.type === "reset-game") {
      if (!this.tttPlayers.has(playerId)) return;
      this.resetBoard();
      await this.persistGameState();
      this.broadcast({ type: "room-state", state: this.getSnapshot() });
      return;
    }

    if (data.type === "leave-room") {
      await this.removePlayer(socket);
    }
  }

  async webSocketClose(socket) { await this.ready; await this.removePlayer(socket); }
  async webSocketError(socket) { await this.ready; await this.removePlayer(socket); }

  async removePlayer(socket) {
    const playerId = socket.deserializeAttachment()?.playerId;
    if (!playerId) return;

    this.playerStates.delete(playerId);
    this.tttPlayers.delete(playerId);
    this.resetBoard();
    await this.persistGameState();

    const remaining = Math.max(0, this.ctx.getWebSockets().length - 1);
    this.broadcast({ type: "playerLeft", id: playerId, players: remaining }, socket);
    this.broadcast({ type: "room-state", state: this.getSnapshot() }, socket);
    await this.updateLobbyCount(remaining);
  }

  async updateLobbyCount(players) {
    try {
      const lobby = this.env.LOBBY_MANAGER.get(this.env.LOBBY_MANAGER.idFromName("global-lobby"));
      await lobby.fetch("https://lobby.internal/internal/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: this.ctx.id.name, players })
      });
    } catch {}
  }

  send(socket, data) {
    try { if (socket.readyState === 1) socket.send(JSON.stringify(data)); } catch {}
  }

  broadcast(data, exceptSocket = null) {
    const message = JSON.stringify(data);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== exceptSocket) {
        try { if (socket.readyState === 1) socket.send(message); } catch {}
      }
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);
      if (!env?.LOBBY_MANAGER) {
        return json({ ok: false, error: "Binding LOBBY_MANAGER ausente no Worker." }, 500);
      }

      const lobby = env.LOBBY_MANAGER.get(env.LOBBY_MANAGER.idFromName("global-lobby"));

      if (url.pathname === "/pastefy" && request.method === "GET") {
        const reloadNow = shouldForceReload(url);
        const pastefyUrl = String(env.METERED_ACCOUNTS_URL || PASTEFY_ACCOUNTS_URL).trim();

        try {
          const resp = await fetch(pastefyUrl, {
            headers: { Accept: "application/json, text/plain;q=0.9" },
            ...(reloadNow ? { cache: "no-store" } : {})
          });
          const rawText = await resp.text();
          if (!resp.ok) {
            return json({ ok: false, status: resp.status, error: `HTTP ${resp.status}`, raw: rawText }, 502);
          }

          const accounts = await getMeteredAccounts(env, reloadNow);
          return json({
            ok: true,
            reloaded: reloadNow,
            url: pastefyUrl,
            total: accounts.length,
            accounts
          });
        } catch (err) {
          return json({ ok: false, error: err.message || "Falha ao ler Pastefy" }, 500);
        }
      }

      if ((url.pathname === "/ice-config" || url.pathname === "/ice-config/reload") && request.method === "GET") {
        const reloadNow = shouldForceReload(url) || url.pathname.endsWith("/reload");
        const query = new URLSearchParams();
        for (const k of ["account", "force"]) {
          if (url.searchParams.has(k)) query.set(k, url.searchParams.get(k));
        }
        if (reloadNow) query.set("reload", "1");
        const qs = query.toString();

        const internalPath = url.pathname.endsWith("/reload")
          ? `/internal/ice-config/reload${qs ? `?${qs}` : ""}`
          : `/internal/ice-config${qs ? `?${qs}` : ""}`;

        const response = await lobby.fetch(`https://lobby.internal${internalPath}`);
        const rawBody = await response.text();
        if (!response.ok) return new Response(rawBody, { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS } });

        try {
          const parsed = JSON.parse(rawBody);
          const accounts = await getMeteredAccounts(env, reloadNow);
          const activeAccount = accounts.find((a) => a.username === parsed.username) || accounts[0];
          const realUsage = await fetchRealMeteredUsage(activeAccount, reloadNow);

          if (realUsage) {
            Object.assign(parsed, {
              usedMb: realUsage.usedMb,
              remainingMb: realUsage.remainingMb,
              limitMb: realUsage.limitMb,
              exhausted: realUsage.exhausted
            });
          }
          return json(parsed, response.status);
        } catch {
          return new Response(rawBody, { status: response.status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS } });
        }
      }

      if (url.pathname === "/ice-config/report-failure" || url.pathname === "/ice-config/usage") {
        const textBody = request.method !== "GET" && request.method !== "HEAD" ? await request.text() : "{}";
        const response = await lobby.fetch(`https://lobby.internal/internal${url.pathname}${url.search}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: textBody || "{}"
        });
        return new Response(await response.text(), {
          status: response.status,
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }
        });
      }

      if (["/rooms/create", "/rooms/list", "/rooms/join", "/matchmaking/find"].includes(url.pathname)) {
        const forwardHeaders = new Headers();
        forwardHeaders.set("Content-Type", request.headers.get("Content-Type") || "application/json");

        const init = {
          method: request.method,
          headers: forwardHeaders
        };
        if (request.method !== "GET" && request.method !== "HEAD") {
          init.body = (await request.text()) || "{}";
        }

        const response = await lobby.fetch(`https://lobby.internal${url.pathname}${url.search}`, init);
        const bodyText = await response.text();
        const headers = new Headers(response.headers);
        for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
        if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json; charset=utf-8");
        return new Response(bodyText, { status: response.status, headers });
      }

      if (url.pathname === "/game") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return new Response("Use WebSocket.", { status: 400, headers: CORS_HEADERS });
        }
        const code = safeRoomName(url.searchParams.get("room")).toUpperCase();
        if (!code) return new Response("Código da sala obrigatório.", { status: 400, headers: CORS_HEADERS });

        const roomResponse = await lobby.fetch(`https://lobby.internal/internal/room?code=${encodeURIComponent(code)}`);
        if (!roomResponse.ok) return new Response("Sala não encontrada.", { status: 404, headers: CORS_HEADERS });

        const { room } = await roomResponse.json();
        const reqRegion = url.searchParams.get("region");
        if (reqRegion && normalizeRegion(reqRegion) !== room.region) {
          return new Response("A região não corresponde à sala.", { status: 400, headers: CORS_HEADERS });
        }

        const roomDO = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code), {
          locationHint: room.region === "EU" ? "weur" : "sam"
        });
        return roomDO.fetch(request);
      }

      if (url.pathname === "/health") {
        return json({ ok: true, service: "ONY Multiplayer", regions: ["BR", "EU"], maxPlayers: MAX_PLAYERS });
      }

      return json({
        ok: true,
        service: "ONY Multiplayer Server",
        endpoints: [
          "GET /pastefy",
          "GET /pastefy?reload=1",
          "POST /rooms/create",
          "GET /rooms/list?region=BR",
          "POST /rooms/join",
          "POST /matchmaking/find",
          "GET /game?room=CODIGO",
          "GET /ice-config",
          "GET /ice-config/reload",
          "POST /ice-config/report-failure",
          "POST /ice-config/usage",
          "GET /health"
        ]
      });
    } catch (err) {
      return json({
        ok: false,
        error: err?.message || "Erro interno no Worker"
      }, 500);
    }
  }
};
