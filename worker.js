
export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const url = new URL(request.url);

    if (url.pathname !== "/" && url.pathname !== "/api/consumo") {
      return Response.json(
        { error: "Rota não encontrada" },
        { status: 404, headers: cors }
      );
    }

    if (request.method !== "GET") {
      return Response.json(
        { error: "Método não permitido" },
        { status: 405, headers: cors }
      );
    }

    try {
      const apiUrl =
        `https://${env.METERED_DOMAIN}/api/v1/turn/current_usage` +
        `?secretKey=${encodeURIComponent(env.METERED_SECRET_KEY)}`;

      const response = await fetch(apiUrl);
      const data = await response.json();

      if (!response.ok) {
        return Response.json(
          { error: data.message || "Erro na Metered" },
          { status: response.status, headers: cors }
        );
      }

      return Response.json({
        quotaInGB: data.quotaInGB,
        usageInGB: data.usageInGB,
        overageInGB: data.overageInGB,
        remainingInGB: Math.max(
          0,
          data.quotaInGB - data.usageInGB
        )
      }, {
        headers: {
          ...cors,
          "Cache-Control": "no-store"
        }
      });

    } catch (error) {
      return Response.json(
        { error: error.message },
        { status: 500, headers: cors }
      );
    }
  }
};
