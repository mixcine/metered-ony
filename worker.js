
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 5;
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS
    }
  });
}

function validRoom(value) {
  return /^[A-Z0-9_-]{3,24}$/i.test(value || "");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    // Configuração ICE do Metered
    if (url.pathname === "/ice-config") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      if (!env.METERED_API_KEY) {
        return json({
          ok: false,
          error: "METERED_API_KEY não configurada no Cloudflare"
        }, 500);
      }

      try {
        const response = await fetch(
          "https://onybye.metered.live/api/v1/turn/credentials?apiKey=" +
          encodeURIComponent(env.METERED_API_KEY)
        );

        const data = await response.json();

        if (!response.ok || !Array.isArray(data)) {
          return json({
            ok: false,
            error: "O Metered não retornou uma lista ICE válida",
            status: response.status
          }, 502);
        }

        return json({
          ok: true,
          iceServers: data
        });
      } catch (error) {
        return json({
          ok: false,
          error: "Falha ao consultar o Metered"
        }, 502);
      }
    }

    // Sala multiplayer
    if (url.pathname === "/game") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("WebSocket required", { status: 426 });
      }

      let room = (url.searchParams.get("room") || "LOBBY").toUpperCase();
      const region = (url.searchParams.get("region") || "BR").toUpperCase();

      if (!validRoom(room)) {
        return new Response("Invalid room", { status: 400 });
      }

      if (!["BR", "EU"].includes(region)) {
        return new Response("Invalid region", { status: 400 });
      }

      const roomId = env.GAME_ROOM.idFromName(region + ":" + room);
      const stub = env.GAME_ROOM.get(roomId);

      return stub.fetch(request);
    }

    if (url.pathname === "/") {
      return json({
        ok: true,
        service: "ONY Multiplayer Server",
        routes: [
          "GET /ice-config",
          "GET /game?room=CODIGO&region=BR"
        ]
      });
    }

    return new Response("Not Found", { status: 404 });
  }
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  sockets() {
    return this.ctx.getWebSockets();
  }

  state(ws) {
    return ws.deserializeAttachment() || {};
  }

  send(ws, data) {
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(data));
      }
    } catch (_) {}
  }

  broadcast(data, except = null) {
    for (const ws of this.sockets()) {
      if (ws !== except) this.send(ws, data);
    }
  }

  findPlayer(id) {
    return this.sockets().find(ws => this.state(ws).id === id);
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }

    const sockets = this.sockets();

    if (sockets.length >= MAX_PLAYERS) {
      return new Response("ROOM_FULL", { status: 403 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);

    const player = {
      id,
      x: 0,
      z: 0,
      rotation: 0,
      voice: false,
      joinedAt: Date.now()
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(player);

    const existing = this.sockets()
      .filter(ws => ws !== server)
      .map(ws => this.state(ws));

    this.send(server, {
      type: "welcome",
      id,
      players: existing.map(p => ({
        id: p.id,
        x: p.x,
        z: p.z,
        rotation: p.rotation,
        voice: p.voice
      })),
      maxPlayers: MAX_PLAYERS
    });

    this.broadcast({
      type: "playerJoined",
      player
    }, server);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async webSocketMessage(ws, message) {
    let data;

    try {
      data = JSON.parse(
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message)
      );
    } catch (_) {
      return;
    }

    const player = this.state(ws);
    if (!player.id || !data || typeof data.type !== "string") return;

    // Movimento
    if (data.type === "move") {
      const x = Number(data.x);
      const z = Number(data.z);
      const rotation = Number(data.rotation);

      if (
        !Number.isFinite(x) ||
        !Number.isFinite(z) ||
        !Number.isFinite(rotation) ||
        Math.abs(x) > 10000 ||
        Math.abs(z) > 10000
      ) return;

      const updated = {
        ...player,
        x,
        z,
        rotation
      };

      ws.serializeAttachment(updated);

      this.broadcast({
        type: "playerMove",
        id: player.id,
        x,
        z,
        rotation
      }, ws);

      return;
    }

    // Estado do microfone
    if (data.type === "voice-ready" || data.type === "voice-left") {
      const voice = data.type === "voice-ready";

      ws.serializeAttachment({
        ...player,
        voice
      });

      this.broadcast({
        type: data.type,
        id: player.id
      }, ws);

      return;
    }

    // Sinalização WebRTC: offer, answer e ICE
    if (
      data.type === "voice-offer" ||
      data.type === "voice-answer" ||
      data.type === "voice-ice"
    ) {
      const targetId = String(data.to || "");
      if (!targetId || targetId === player.id) return;

      const target = this.findPlayer(targetId);
      if (!target) return;

      this.send(target, {
        type: data.type,
        from: player.id,
        description: data.description || null,
        candidate: data.candidate || null
      });
    }
  }

  async webSocketClose(ws, code, reason) {
    const player = this.state(ws);

    if (player.id) {
      this.broadcast({
        type: "playerLeft",
        id: player.id
      }, ws);
    }

    try {
      ws.close(code, reason);
    } catch (_) {}
  }

  async webSocketError(ws) {
    const player = this.state(ws);

    if (player.id) {
      this.broadcast({
        type: "playerLeft",
        id: player.id
      }, ws);
    }
  }
}
