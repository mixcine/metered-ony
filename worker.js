
const METERED_DOMAIN = "onybye.metered.live";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (url.pathname === "/" || url.pathname === "/api/usage") {
      if (request.method !== "GET") {
        return Response.json(
          { error: "Método não permitido" },
          { status: 405, headers: corsHeaders }
        );
      }

      if (!env.METERED_SECRET_KEY) {
        return Response.json(
          { error: "Configure METERED_SECRET_KEY na Cloudflare" },
          { status: 500, headers: corsHeaders }
        );
      }

      try {
        const apiUrl = new URL(
          `https://${METERED_DOMAIN}/api/v1/turn/current_usage`
        );

        apiUrl.searchParams.set(
          "secretKey",
          env.METERED_SECRET_KEY
        );

        const response = await fetch(apiUrl.toString(), {
          method: "GET",
          headers: {
            "Accept": "application/json"
          }
        });

        const raw = await response.text();

        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          return Response.json(
            {
              error: "A Metered retornou uma resposta inválida",
              status: response.status
            },
            { status: 502, headers: corsHeaders }
          );
        }

        if (!response.ok) {
          return Response.json(
            {
              error: "Erro na API Metered",
              status: response.status,
              details: data
            },
            { status: 502, headers: corsHeaders }
          );
        }

        return Response.json(
          {
            success: true,
            domain: METERED_DOMAIN,
            quotaInGB: data.quotaInGB,
            usageInGB: data.usageInGB,
            overageInGB: data.overageInGB,
            updatedAt: new Date().toISOString()
          },
          { headers: corsHeaders }
        );

      } catch (error) {
        return Response.json(
          {
            error: "Falha ao consultar consumo",
            details: error.message
          },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    return Response.json(
      { error: "Rota não encontrada" },
      { status: 404, headers: corsHeaders }
    );
  }
};
