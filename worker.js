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

const DEFAULT_LIMIT_MB = 522;
const DEFAULT_CYCLE_DAYS = 30;
const DEFAULT_PASTEFY_PASTE_ID = "9C3c3XpX";
const PASTEFY_API_BASE = "https://pastefy.app/api/v2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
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

function resolvePasteId(env) {
  return String(env?.PASTEFY_PASTE_ID || DEFAULT_PASTEFY_PASTE_ID || "").trim();
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(dateOrIso, days) {
  const parsed = dateOrIso ? new Date(`${String(dateOrIso).slice(0, 10)}T00:00:00Z`) : new Date();
  const base = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const next = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
  return next.toISOString().slice(0, 10);
}

function calcDaysRemaining(reiniciaEm) {
  if (!reiniciaEm) return 0;
  const target = new Date(`${String(reiniciaEm).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(target.getTime())) return 0;
  const diffMs = target.getTime() - Date.now();
  return Math.max(0, Math.ceil(diffMs / (24 * 60 * 60 * 1000)));
}

function normalizeStatus(rawStatus, usedMb, limitMb) {
  const normalized = String(rawStatus || "").trim().toLowerCase();

  if (normalized === "blocked" || normalized === "bloqueada") {
    return "bloqueada";
  }
  if (normalized === "inactive" || normalized === "inativa") {
    return "inativa";
  }
  if (usedMb >= limitMb) {
    return "esgotada";
  }
  if (
    normalized === "unavailable" ||
    normalized === "exhausted" ||
    normalized === "esgotada"
  ) {
    return "esgotada";
  }
  if (normalized === "active" || normalized === "ativa" || !normalized) {
    return "ativa";
  }
  return normalized;
}

function normalizeAccount(raw = {}, idx = 0, defaultLimitMb = DEFAULT_LIMIT_MB) {
  const parsedLimit = Number(raw.limitMb ?? raw.limiteMb ?? defaultLimitMb);
  const limitMb = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : defaultLimitMb;

  const rawUsed = Number(raw.usedMb ?? raw.usadoMb ?? 0);
  const usedMb = Number.isFinite(rawUsed) && rawUsed >= 0 ? Number(rawUsed.toFixed(2)) : 0;

  const cycleStart = String(raw.cycleStart || raw.criadoEm || todayIsoDate()).slice(0, 10);
  const reiniciaEm = String(
    raw.reiniciaEm || raw.resetAt || addDaysIso(cycleStart, DEFAULT_CYCLE_DAYS)
  ).slice(0, 10);

  const status = normalizeStatus(raw.status, usedMb, limitMb);

  const dominio = String(
    raw.dominio || raw.domain || raw.accountLabel || `conta-${idx + 1}.metered.live`
  ).trim();

  return {
    id: String(raw.id || `acc_${idx + 1}`).trim(),
    dominio,
    username: String(raw.username || "").trim(),
    credential: String(raw.credential || "").trim(),
    secretKey: String(raw.secretKey || "").trim(),
    acc_t: String(raw.acc_t || "").trim(),
    status,
    usedMb,
    limitMb,
    cycleStart,
    reiniciaEm,
    lastFailureReason: String(raw.lastFailureReason || ""),
    lastFailureAt: raw.lastFailureAt || null
  };
}

function parsePastefyPayload(text, defaultLimitMb) {
  let parsed = text;
  if (typeof text === "string") {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("Resposta do Pastefy não é um JSON válido.");
    }
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (typeof parsed.contents === "string") {
      return parsePastefyPayload(parsed.contents, defaultLimitMb);
    }
    if (parsed.paste && typeof parsed.paste.content === "string") {
      return parsePastefyPayload(parsed.paste.content, defaultLimitMb);
    }
    if (Array.isArray(parsed.accounts)) {
      return {
        wrapper: parsed,
        accounts: parsed.accounts.map((a, i) => normalizeAccount(a, i, defaultLimitMb))
      };
    }
  }

  if (Array.isArray(parsed)) {
    if (parsed[0] && typeof parsed[0].contents === "string") {
      return parsePastefyPayload(parsed[0].contents, defaultLimitMb);
    }
    return {
      wrapper: null,
      accounts: parsed.map((a, i) => normalizeAccount(a, i, defaultLimitMb))
    };
  }

  throw new Error("Formato JSON inválido no Pastefy.");
}

function serializePastefyPayload(wrapper, accounts) {
  if (wrapper && typeof wrapper === "object" && Array.isArray(wrapper.accounts)) {
    return JSON.stringify(
      {
        ...wrapper,
        updatedAt: new Date().toISOString(),
        accounts
      },
      null,
      2
    );
  }
  return JSON.stringify(accounts, null, 2);
}

function buildPastefyHeaders(env, includeJsonContentType = false) {
  const headers = {
    "Cache-Control": "no-store"
  };
  if (includeJsonContentType) {
    headers["Content-Type"] = "application/json";
  }
  if (env?.PASTEFY_API_KEY) {
    headers.Authorization = `Bearer ${String(env.PASTEFY_API_KEY).trim()}`;
  }
  return headers;
}

async function loadAccountsFromPastefy(env) {
  const pasteId = resolvePasteId(env);
  if (!pasteId) {
    throw new Error("PASTEFY_PASTE_ID não configurado.");
  }

  const parsedLimit = Number(env?.DEFAULT_LIMIT_MB);
  const defaultLimitMb = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : DEFAULT_LIMIT_MB;
  const rawUrl = `https://pastefy.app/${encodeURIComponent(pasteId)}/raw?t=${Date.now()}`;

  const resp = await fetch(rawUrl, {
    headers: buildPastefyHeaders(env, false),
    cache: "no-store"
  });

  if (!resp.ok) {
    throw new Error(`Falha ao ler Pastefy (HTTP ${resp.status})`);
  }

  const text = await resp.text();
  return parsePastefyPayload(text, defaultLimitMb);
}

async function saveAccountsToPastefy(env, wrapper, accounts) {
  const pasteId = resolvePasteId(env);
  if (!pasteId) {
    throw new Error("PASTEFY_PASTE_ID não configurado.");
  }

  const content = serializePastefyPayload(wrapper, accounts);
  const patchBody = {
    content,
    ...(wrapper?.title ? { title: String(wrapper.title) } : {})
  };

  const resp = await fetch(`${PASTEFY_API_BASE}/paste/${encodeURIComponent(pasteId)}`, {
    method: "PATCH",
    headers: buildPastefyHeaders(env, true),
    body: JSON.stringify(patchBody)
  });

  if (!resp.ok) {
    const bodyErr = await resp.text().catch(() => "");
    throw new Error(`Falha ao salvar no Pastefy (HTTP ${resp.status}): ${bodyErr.slice(0, 180)}`);
  }
}

function applyAutoCycleReset(accounts, cycleDays = DEFAULT_CYCLE_DAYS) {
  const today = todayIsoDate();
  let changed = false;

  for (const acc of accounts) {
    if (acc.status === "bloqueada" || acc.status === "inativa") {
      continue;
    }
    if (acc.reiniciaEm && today >= acc.reiniciaEm) {
      acc.usedMb = 0;
      acc.status = "ativa";
      acc.cycleStart = today;
      acc.reiniciaEm = addDaysIso(today, cycleDays);
      acc.lastFailureReason = "";
      acc.lastFailureAt = null;
      changed = true;
    }
  }

  return changed;
}

function isAccountUsable(acc) {
  return Boolean(
    acc &&
      acc.username &&
      acc.credential &&
      acc.status === "ativa" &&
      acc.usedMb < acc.limitMb
  );
}

function pickActiveAccount(accounts) {
  return (
    accounts.find((a) => isAccountUsable(a)) ||
    accounts.find(
      (a) =>
        a.username &&
        a.credential &&
        a.status !== "bloqueada" &&
        a.status !== "inativa"
    ) ||
    accounts.find((a) => a.username && a.credential) ||
    accounts[0] ||
    null
  );
}

function buildIceServers(acc) {
  const servers = [
    { urls: "stun:stun.relay.metered.ca:80" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];

  if (acc && acc.username && acc.credential) {
    const relayHost = "global.relay.metered.ca";
    servers.push(
      { urls: `turn:${relayHost}:80`, username: acc.username, credential: acc.credential },
      { urls: `turn:${relayHost}:80?transport=tcp`, username: acc.username, credential: acc.credential },
      { urls: `turn:${relayHost}:443`, username: acc.username, credential: acc.credential },
      { urls: `turns:${relayHost}:443?transport=tcp`, username: acc.username, credential: acc.credential }
    );
  }

  return servers;
}

function buildClientTurnPayload(acc, extra = {}) {
  const usedMb = Number((acc?.usedMb ?? 0).toFixed(2));
  const limitMb = Number(acc?.limitMb ?? DEFAULT_LIMIT_MB);
  const exhausted = Boolean(acc && (acc.status === "esgotada" || usedMb >= limitMb));
  const reiniciaEm = acc?.reiniciaEm || "";

  return {
    ok: true,
    accountId: acc?.id || "",
    accountLabel: acc?.dominio || acc?.id || "Conta",
    domain: acc?.dominio || "",
    username: acc?.username || "",
    status: exhausted ? "esgotada" : acc?.status || "ativa",
    usedMb,
    limitMb,
    reiniciaEm,
    daysRemaining: calcDaysRemaining(reiniciaEm),
    exhausted,
    iceServers: buildIceServers(acc),
    ...extra
  };
}

async function handleListAccounts(env) {
  const { accounts } = await loadAccountsFromPastefy(env);
  return jsonResponse({
    ok: true,
    pasteId: resolvePasteId(env),
    total: accounts.length,
    accounts: accounts.map((acc) => ({
      id: acc.id,
      dominio: acc.dominio,
      username: acc.username,
      credential: acc.credential,
      secretKey: acc.secretKey,
      acc_t: acc.acc_t,
      status: acc.status,
      usedMb: acc.usedMb,
      limitMb: acc.limitMb,
      cycleStart: acc.cycleStart,
      reiniciaEm: acc.reiniciaEm
    }))
  });
}

async function handleSelectAccount(request, env) {
  const body = await readJson(request) || {};
  const targetId = String(body.id || "").trim();
  const targetDomain = String(body.dominio || body.domain || "").trim().toLowerCase();
  const targetUsername = String(body.username || "").trim();
  const cycleDays = Number(env.CYCLE_DAYS) || DEFAULT_CYCLE_DAYS;

  if (!targetId && !targetDomain && !targetUsername) {
    return jsonResponse(
      { error: "Informe id, dominio ou username para trocar de conta." },
      400
    );
  }

  const { wrapper, accounts } = await loadAccountsFromPastefy(env);
  applyAutoCycleReset(accounts, cycleDays);

  const selectedIndex = accounts.findIndex(
    (a) =>
      (targetId && a.id === targetId) ||
      (targetDomain && a.dominio.toLowerCase() === targetDomain) ||
      (targetUsername && a.username === targetUsername)
  );

  if (selectedIndex === -1) {
    return jsonResponse({ error: "Conta não encontrada na lista do Pastefy." }, 404);
  }

  const targetAcc = accounts[selectedIndex];
  if (targetAcc.status === "bloqueada" || targetAcc.status === "inativa") {
    return jsonResponse(
      { error: `Conta está ${targetAcc.status} e não pode ser ativada.` },
      409
    );
  }

  targetAcc.status = "ativa";
  if (targetAcc.usedMb >= targetAcc.limitMb) {
    targetAcc.usedMb = 0;
  }
  targetAcc.lastFailureReason = "";
  targetAcc.lastFailureAt = null;

  await saveAccountsToPastefy(env, wrapper, accounts);

  return jsonResponse(
    buildClientTurnPayload(targetAcc, {
      selectedAccountId: targetAcc.id,
      totalAccounts: accounts.length
    })
  );
}

async function handleIceConfig(request, env) {
  const url = new URL(request.url);
  const force = url.searchParams.get("force") === "1";
  const cycleDays = Number(env.CYCLE_DAYS) || DEFAULT_CYCLE_DAYS;

  const { wrapper, accounts } = await loadAccountsFromPastefy(env);
  if (!accounts.length) {
    return jsonResponse({ error: "Nenhuma conta TURN encontrada no Pastefy." }, 404);
  }

  const resetChanged = applyAutoCycleReset(accounts, cycleDays);
  if (resetChanged) {
    await saveAccountsToPastefy(env, wrapper, accounts);
  }

  const active = pickActiveAccount(accounts);
  return jsonResponse(
    buildClientTurnPayload(active, {
      forceRefreshed: force,
      totalAccounts: accounts.length
    })
  );
}

async function handleUsage(request, env) {
  const body = await readJson(request) || {};
  const username = String(body.username || "").trim();
  const bytes = Number(body.bytes || 0);
  const cycleDays = Number(env.CYCLE_DAYS) || DEFAULT_CYCLE_DAYS;

  if (!Number.isFinite(bytes) || bytes <= 0) {
    return jsonResponse({ error: "Parâmetro 'bytes' inválido em /ice-config/usage." }, 400);
  }

  const { wrapper, accounts } = await loadAccountsFromPastefy(env);
  applyAutoCycleReset(accounts, cycleDays);

  const acc = username
    ? accounts.find((a) => a.username === username)
    : pickActiveAccount(accounts);

  if (!acc) {
    return jsonResponse({ error: "Conta TURN não encontrada." }, 404);
  }

  const addedMb = bytes / (1024 * 1024);
  acc.usedMb = Number((acc.usedMb + addedMb).toFixed(2));

  if (acc.usedMb >= acc.limitMb) {
    acc.status = "esgotada";
  }

  await saveAccountsToPastefy(env, wrapper, accounts);

  const nextActive = acc.status === "esgotada" ? pickActiveAccount(accounts) : acc;

  return jsonResponse({
    ok: true,
    accountId: acc.id,
    accountLabel: acc.dominio,
    domain: acc.dominio,
    username: acc.username,
    usedMb: acc.usedMb,
    limitMb: acc.limitMb,
    reiniciaEm: acc.reiniciaEm,
    daysRemaining: calcDaysRemaining(acc.reiniciaEm),
    exhausted: acc.status === "esgotada",
    nextAccountLabel: nextActive?.dominio || acc.dominio,
    nextUsername: nextActive?.username || acc.username
  });
}

async function handleReportFailure(request, env) {
  const body = await readJson(request) || {};
  const username = String(body.username || "").trim();
  const reason = String(body.reason || "ice_failed").trim();
  const forceExhaust = Boolean(body.force);
  const cycleDays = Number(env.CYCLE_DAYS) || DEFAULT_CYCLE_DAYS;

  const { wrapper, accounts } = await loadAccountsFromPastefy(env);
  applyAutoCycleReset(accounts, cycleDays);

  const currentAcc = accounts.find((a) => a.username === username) || pickActiveAccount(accounts);
  if (currentAcc) {
    currentAcc.lastFailureReason = reason;
    currentAcc.lastFailureAt = new Date().toISOString();
    if (
      forceExhaust ||
      reason === "quota_exhausted" ||
      reason === "auth_failed" ||
      reason === "unavailable"
    ) {
      currentAcc.status = "esgotada";
    }
  }

  const nextAcc =
    accounts.find(
      (a) => a.username !== currentAcc?.username && isAccountUsable(a)
    ) ||
    accounts.find(
      (a) =>
        a.username !== currentAcc?.username &&
        a.username &&
        a.credential &&
        a.status !== "bloqueada" &&
        a.status !== "inativa"
    ) ||
    currentAcc;

  await saveAccountsToPastefy(env, wrapper, accounts);

  return jsonResponse(
    buildClientTurnPayload(nextAcc, {
      previousUsername: currentAcc?.username || "",
      nextAccountLabel: nextAcc?.dominio || "",
      nextUsername: nextAcc?.username || "",
      switchedReason: reason
    })
  );
}

export class LobbyManager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const rooms = await ctx.storage.get("rooms");
      this.rooms = rooms && typeof rooms === "object" ? rooms : {};
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/internal/room" && request.method === "GET") {
      const code = safeRoomName(url.searchParams.get("code")).toUpperCase();
      const room = this.rooms[code];
      return room
        ? jsonResponse({ ok: true, room })
        : jsonResponse({ ok: false, error: "Sala não encontrada." }, 404);
    }

    if (url.pathname === "/internal/update" && request.method === "POST") {
      const body = await readJson(request);
      if (!body || typeof body.code !== "string") {
        return jsonResponse({ error: "Dados inválidos." }, 400);
      }
      const code = body.code.toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return jsonResponse({ error: "Sala não encontrada." }, 404);
      }
      const players = Number(body.players);
      room.players = Number.isFinite(players)
        ? Math.max(0, Math.min(MAX_PLAYERS, Math.floor(players)))
        : room.players;
      room.updatedAt = Date.now();

      if (room.players === 0) {
        delete this.rooms[code];
      } else {
        room.status = room.players >= MAX_PLAYERS ? "full" : "waiting";
        this.rooms[code] = room;
      }

      await this.ctx.storage.put("rooms", this.rooms);
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/rooms/create" && request.method === "POST") {
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const name = safeRoomName(body?.name) || "Partida ONY";
      const code = await this.createRoom({ region, name });
      return jsonResponse({
        ok: true,
        code,
        room: this.rooms[code],
        maxPlayers: MAX_PLAYERS
      }, 201);
    }

    if (url.pathname === "/rooms/list" && request.method === "GET") {
      const requestedRegion = url.searchParams.get("region");
      const region = requestedRegion ? normalizeRegion(requestedRegion) : null;
      const rooms = Object.values(this.rooms)
        .filter((room) => room.players < MAX_PLAYERS && (!region || room.region === region))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return jsonResponse({ ok: true, rooms, maxPlayers: MAX_PLAYERS });
    }

    if (url.pathname === "/rooms/join" && request.method === "POST") {
      const body = await readJson(request);
      const code = safeRoomName(body?.code).toUpperCase();
      const room = this.rooms[code];
      if (!room) {
        return jsonResponse({ ok: false, error: "Código de sala inválido." }, 404);
      }
      if (room.players >= MAX_PLAYERS) {
        return jsonResponse({ ok: false, error: "Esta sala está cheia." }, 409);
      }
      return jsonResponse({
        ok: true,
        code,
        region: room.region,
        roomName: room.name,
        players: room.players,
        maxPlayers: MAX_PLAYERS
      });
    }

    if (url.pathname === "/matchmaking/find" && request.method === "POST") {
      const body = await readJson(request);
      const region = normalizeRegion(body?.region);
      const available = Object.values(this.rooms)
        .filter((room) => room.region === region && room.players < MAX_PLAYERS)
        .sort((a, b) => a.players - b.players || b.updatedAt - a.updatedAt)[0];

      if (available) {
        return jsonResponse({
          ok: true,
          code: available.code,
          region: available.region,
          players: available.players,
          maxPlayers: MAX_PLAYERS,
          created: false
        });
      }

      const code = await this.createRoom({ region, name: "Partida rápida" });
      return jsonResponse({
        ok: true,
        code,
        region,
        players: 0,
        maxPlayers: MAX_PLAYERS,
        created: true
      }, 201);
    }

    return jsonResponse({ error: "Rota do LobbyManager não encontrada." }, 404);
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
          this.playerStates.set(attachment.playerId, attachment.state || this.defaultPlayerState());
        }
      }
    });
  }

  defaultPlayerState() {
    return { x: 0, y: 0, z: 0, rotation: 0, micActive: false };
  }

  async fetch(request) {
    await this.ready;
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({
        ok: true,
        service: "ONY GameRoom",
        players: this.ctx.getWebSockets().length,
        maxPlayers: MAX_PLAYERS
      });
    }

    const activeSockets = this.ctx.getWebSockets();
    if (activeSockets.length >= MAX_PLAYERS) {
      return new Response("Sala cheia. Limite de 5 jogadores.", { status: 409, headers: CORS_HEADERS });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const playerId = crypto.randomUUID();
    const state = this.defaultPlayerState();

    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId, state });
    this.playerStates.set(playerId, state);

    this.send(server, {
      type: "welcome",
      id: playerId,
      serverTime: Date.now(),
      maxPlayers: MAX_PLAYERS,
      players: activeSockets.length + 1
    });

    for (const socket of activeSockets) {
      const attachment = socket.deserializeAttachment();
      if (!attachment?.playerId) continue;
      const existingState = attachment.state || this.defaultPlayerState();
      this.send(server, {
        type: "existingPlayer",
        id: attachment.playerId,
        ...existingState
      });
    }

    this.broadcast({
      type: "playerJoined",
      id: playerId,
      ...state,
      players: activeSockets.length + 1,
      maxPlayers: MAX_PLAYERS
    }, server);

    await this.updateLobbyCount(activeSockets.length + 1);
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
      const rawText = typeof data.message === "string"
        ? data.message
        : typeof data.text === "string"
          ? data.text
          : "";
      const cleanMessage = rawText.trim().slice(0, 120);
      if (!cleanMessage) return;
      this.broadcast({
        type: "quickMessage",
        id: playerId,
        from: playerId,
        senderId: playerId,
        message: cleanMessage
      }, socket);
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
      const timestamp = Number.isFinite(clientTime) && Math.abs(Date.now() - clientTime) < 6e4
        ? clientTime
        : Date.now();
      const sequence = ++this.moveSequence;

      this.broadcast({
        type: "playerMove",
        id: playerId,
        x,
        y,
        z,
        rotation,
        t: timestamp,
        seq: sequence,
        serverTime: Date.now()
      }, socket);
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
    if (!playerId) return;

    this.playerStates.delete(playerId);
    this.tttPlayers.delete(playerId);
    this.resetMatchIfNeeded();
    await this.persistGameState();

    const remaining = Math.max(0, this.ctx.getWebSockets().length - 1);
    this.broadcast({ type: "playerLeft", id: playerId, players: remaining }, socket);
    this.broadcast({ type: "room-state", state: await this.getRoomSnapshot() }, socket);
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
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/{2,}/g, "/");

    try {
      if (request.method === "GET" && pathname === "/") {
        return jsonResponse({
          ok: true,
          service: "ONY Multiplayer & TURN Server",
          pasteId: resolvePasteId(env),
          routes: [
            "POST /rooms/create",
            "GET /rooms/list?region=BR",
            "POST /rooms/join",
            "POST /matchmaking/find",
            "GET /game?room=CODIGO&region=BR",
            "GET /ice-config",
            "GET /ice-config/accounts",
            "POST /ice-config/select-account",
            "POST /ice-config/usage",
            "POST /ice-config/report-failure",
            "GET /health"
          ]
        });
      }

      if (request.method === "GET" && pathname === "/health") {
        return jsonResponse({
          ok: true,
          service: "ONY Multiplayer",
          regions: ["BR", "EU"],
          maxPlayers: MAX_PLAYERS
        });
      }

      if (request.method === "GET" && pathname === "/ice-config") {
        return await handleIceConfig(request, env);
      }

      if (request.method === "GET" && pathname === "/ice-config/accounts") {
        return await handleListAccounts(env);
      }

      if (request.method === "POST" && pathname === "/ice-config/select-account") {
        return await handleSelectAccount(request, env);
      }

      if (request.method === "POST" && pathname === "/ice-config/usage") {
        return await handleUsage(request, env);
      }

      if (request.method === "POST" && pathname === "/ice-config/report-failure") {
        return await handleReportFailure(request, env);
      }

      if (
        pathname === "/rooms/create" ||
        pathname === "/rooms/list" ||
        pathname === "/rooms/join" ||
        pathname === "/matchmaking/find"
      ) {
        if (!env.LOBBY_MANAGER) {
          return jsonResponse({ error: "Binding LOBBY_MANAGER não configurado no wrangler.toml." }, 500);
        }
        const lobbyId = env.LOBBY_MANAGER.idFromName("global-lobby");
        const lobby = env.LOBBY_MANAGER.get(lobbyId);
        return await lobby.fetch(
          new Request(`https://lobby.internal${pathname}${url.search}`, request)
        );
      }

      if (pathname === "/game") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return new Response("Use WebSocket.", { status: 400, headers: CORS_HEADERS });
        }

        if (!env.LOBBY_MANAGER || !env.GAME_ROOM) {
          return new Response("Bindings LOBBY_MANAGER ou GAME_ROOM ausentes.", {
            status: 500,
            headers: CORS_HEADERS
          });
        }

        const code = safeRoomName(url.searchParams.get("room")).toUpperCase();
        if (!code) {
          return new Response("Código da sala obrigatório.", { status: 400, headers: CORS_HEADERS });
        }

        const lobbyId = env.LOBBY_MANAGER.idFromName("global-lobby");
        const lobby = env.LOBBY_MANAGER.get(lobbyId);
        const roomResponse = await lobby.fetch(
          `https://lobby.internal/internal/room?code=${encodeURIComponent(code)}`
        );
        if (!roomResponse.ok) {
          return new Response("Sala não encontrada.", { status: 404, headers: CORS_HEADERS });
        }

        const { room } = await roomResponse.json();
        const requestedRegion = url.searchParams.get("region");
        if (requestedRegion && normalizeRegion(requestedRegion) !== room.region) {
          return new Response("A região não corresponde à sala.", { status: 400, headers: CORS_HEADERS });
        }

        const id = env.GAME_ROOM.idFromName(code);
        const locationHint = room.region === "EU" ? "weur" : "sam";
        const gameRoom = env.GAME_ROOM.get(id, { locationHint });
        return await gameRoom.fetch(request);
      }

      return jsonResponse({ error: "Rota não encontrada." }, 404);
    } catch (err) {
      return jsonResponse({ error: err?.message || "Erro interno no Worker." }, 500);
    }
  }
};
