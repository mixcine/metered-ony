
export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    };

    const origin = request.headers.get("Origin");

    if (origin !== env.ALLOWED_ORIGIN) {
      return new Response("Acesso não autorizado", {
        status: 403
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const url = new URL(request.url);

    if (
      request.method !== "GET" ||
      url.pathname !== "/api/turn-usage"
    ) {
      return Response.json(
        { error: "Rota não encontrada" },
        { status: 404, headers: corsHeaders }
      );
    }

    if (!env.METERED_SECRET_KEY) {
      return Response.json(
        { error: "Chave da Metered não configurada" },
        { status: 500, headers: corsHeaders }
      );
    }

    try {
      const apiUrl = new URL(
        "https://onybye.metered.live/api/v1/turn/current_usage"
      );

      apiUrl.searchParams.set(
        "secretKey",
        env.METERED_SECRET_KEY
      );

      const apiResponse = await fetch(apiUrl.toString(), {
        method: "GET",
        headers: {
          "Accept": "application/json"
        },
        signal: AbortSignal.timeout(15000)
      });

      if (!apiResponse.ok) {
        return Response.json(
          {
            error: "Erro na API Metered",
            status: apiResponse.status
          },
          { status: 502, headers: corsHeaders }
        );
      }

      const data = await apiResponse.json();

      const quota = Number(data.quotaInGB);
      const usage = Number(data.usageInGB);
      const overage = Number(data.overageInGB ?? 0);

      if (
        !Number.isFinite(quota) ||
        !Number.isFinite(usage) ||
        !Number.isFinite(overage) ||
        quota < 0 ||
        usage < 0 ||
        overage < 0
      ) {
        throw new Error("Resposta inválida da Metered");
      }

      const remaining = quota === 0
        ? null
        : Math.max(0, quota - usage);

      return Response.json(
        {
          quotaInGB: quota,
          usageInGB: usage,
          overageInGB: overage,
          remainingInGB: remaining,
          updatedAt: new Date().toISOString()
        },
        {
          status: 200,
          headers: corsHeaders
        }
      );

    } catch (error) {
      return Response.json(
        {
          error: "Falha ao consultar consumo Metered"
        },
        {
          status: 502,
          headers: corsHeaders
        }
      );
    }
  }
};
