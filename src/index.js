
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "ozon-seller-analytics",
        database: Boolean(env.DB)
      });
    }

    if (url.pathname === "/api/db-check") {
      try {
        const result = await env.DB
          .prepare("SELECT 1 AS ok")
          .first();

        return Response.json({
          ok: result?.ok === 1,
          database: "connected"
        });
      } catch {
        return Response.json({
          ok: false,
          error: "Database connection failed"
        }, { status: 500 });
      }
    }

    if (url.pathname === "/api/ozon/check") {
      if (!env.OZON_API_KEY || !env.OZON_CLIENT_ID) {
        return Response.json({
          ok: false,
          error: "Ozon credentials are missing"
        }, { status: 500 });
      }

      try {
        const response = await fetch(
          "https://api-seller.ozon.ru/v2/warehouse/list",
          {
            method: "POST",
            headers: {
              "Client-Id": env.OZON_CLIENT_ID,
              "Api-Key": env.OZON_API_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              limit: 100,
              cursor: ""
            })
          }
        );

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
          return Response.json({
            ok: false,
            error: "Ozon API request failed",
            ozon_status: response.status,
            details: data.message || data.error || "Check API permissions"
          }, { status: 502 });
        }

        const warehouses = data.warehouses || [];

        return Response.json({
          ok: true,
          service: "Ozon Seller API",
          connected: true,
          warehouse_count: warehouses.length,
          warehouses: warehouses.map(item => ({
            name: item.name,
            warehouse_id: item.warehouse_id
          }))
        });
      } catch {
        return Response.json({
          ok: false,
          error: "Could not reach Ozon API"
        }, { status: 502 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
