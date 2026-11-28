const CONFIG = {
  APP_ID: "6b015da2344deb23880707ae",
  DOMAIN: "onybye.metered.live",
  TURN_SECRET_KEY: "4PtKDYT3ZR5iNuaUeQqtWbEkRxOY-_UXe7cZJty-SaDP5_31",
  API_KEY: "8b96a0c4c2fd88301783c551a5130a4c7824",
  KEY_ID: "sk_id_7857c682988c0e25b8c57c79d4773aac",
  TURN_USERNAME: "4403ddf2b9dcc48f918e5804",
  TURN_PASSWORD: "3XidVPUFSG5DU/rf"
};

export default {
  async fetch(request) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json; charset=utf-8"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    if (request.method !== "GET") {
      return Response.json(
        { error: "Método não permitido" },
        { status: 405, headers: cors }
      );
    }

    // Rota para retornar configuração ICE/TURN para teste de conectividade
    if (url.pathname === "/api/ice") {
      return Response.json(
        {
          success: true,
          iceServers: [
            { urls: "stun:stun.relay.metered.ca:80" },
            {
              urls: "turn:global.relay.metered.ca:80",
              username: CONFIG.TURN_USERNAME,
              credential: CONFIG.TURN_PASSWORD
            },
            {
              urls: "turn:global.relay.metered.ca:80?transport=tcp",
              username: CONFIG.TURN_USERNAME,
              credential: CONFIG.TURN_PASSWORD
            },
            {
              urls: "turn:global.relay.metered.ca:443",
              username: CONFIG.TURN_USERNAME,
              credential: CONFIG.TURN_PASSWORD
            },
            {
              urls: "turns:global.relay.metered.ca:443?transport=tcp",
              username: CONFIG.TURN_USERNAME,
              credential: CONFIG.TURN_PASSWORD
            }
          ]
        },
        {
          headers: {
            ...cors,
            "Cache-Control": "no-store"
          }
        }
      );
    }

    // Rota principal de uso TURN
    if (url.pathname === "/" || url.pathname === "/api/usage") {
      try {
        const apiUrl = new URL(`https://${CONFIG.DOMAIN}/api/v1/turn/current_usage`);
        apiUrl.searchParams.set("secretKey", CONFIG.TURN_SECRET_KEY);
        apiUrl.searchParams.set("_ts", Date.now().toString());

        const response = await fetch(apiUrl.toString(), {
          method: "GET",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache"
          }
        });

        const raw = await response.text();
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          return Response.json(
            {
              error: "Resposta inválida da Metered",
              httpStatus: response.status,
              response: raw.slice(0, 300)
            },
            { status: 502, headers: cors }
          );
        }

        if (!response.ok) {
          return Response.json(
            {
              error: "Erro na API Metered",
              details: data,
              httpStatus: response.status
            },
            { status: 502, headers: cors }
          );
        }

        const quotaInGB = Number(data.quotaInGB ?? 0);
        const usageInGB = Number(data.usageInGB ?? 0);
        const overageInGB = Number(data.overageInGB ?? 0);
        const remainingInGB = Math.max(0, Number((quotaInGB - usageInGB).toFixed(6)));

        return Response.json(
          {
            success: true,
            appId: CONFIG.APP_ID,
            domain: CONFIG.DOMAIN,
            quotaInGB,
            usageInGB,
            overageInGB,
            remainingInGB,
            rawApi: data,
            updatedAt: new Date().toISOString()
          },
          {
            headers: {
              ...cors,
              "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"
            }
          }
        );
      } catch (error) {
        return Response.json(
          { error: "Falha ao consultar Metered", details: error.message },
          { status: 500, headers: cors }
        );
      }
    }

    return Response.json(
      { error: "Rota não encontrada" },
      { status: 404, headers: cors }
    );
  }
};
