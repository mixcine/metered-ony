
import { DurableObject } from "cloudflare:workers";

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

    // Aceita WebSocket com Hibernation
    this.ctx.acceptWebSocket(server, [playerId]);

    // Envia identificação
    server.send(JSON.stringify({
      type: "welcome",
      id: playerId
    }));

    // Informa entrada aos jogadores existentes
    this.broadcast({
      type: "playerJoined",
      id: playerId
    }, server);

    // Envia jogadores que já estavam conectados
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

    if (!playerId || !data) return;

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
    }
  }

  webSocketClose(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];

    if (!playerId) return;

    this.broadcast({
      type: "playerLeft",
      id: playerId
    }, socket);
  }

  webSocketError(socket) {
    const tags = this.ctx.getTags(socket);
    const playerId = tags[0];

    if (!playerId) return;

    this.broadcast({
      type: "playerLeft",
      id: playerId
    }, socket);
  }

  broadcast(data, exceptSocket = null) {
    const message =
      typeof data === "string"
        ? data
        : JSON.stringify(data);

    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exceptSocket) continue;

      try {
        socket.send(message);
      } catch {
        // Conexão encerrada
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/game") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response(
          "O servidor multiplayer está online. Use WebSocket.",
          { status: 400 }
        );
      }

      const id = env.GAME_ROOM.idFromName("GAME-ROOM-001");
      const room = env.GAME_ROOM.get(id);

      return room.fetch(request);
    }

    return new Response("Servidor multiplayer online!");
  }
};
