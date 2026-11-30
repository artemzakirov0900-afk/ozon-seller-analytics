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
      } catch (error) {
        return Response.json({
          ok: false,
          error: "Database connection failed"
        }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
