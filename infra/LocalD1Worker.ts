import { databaseRequest } from "./D1Gateway.js";

interface Env {
  readonly PdsA: D1Database;
  readonly PdsB: D1Database;
  readonly Relay: D1Database;
  readonly AppView: D1Database;
}

export default {
  fetch(request, env) {
    switch (new URL(request.url).pathname) {
      case "/PdsA":
        return databaseRequest(request, env.PdsA);
      case "/PdsB":
        return databaseRequest(request, env.PdsB);
      case "/Relay":
        return databaseRequest(request, env.Relay);
      case "/AppView":
        return databaseRequest(request, env.AppView);
      default:
        return new Response("Unknown database.", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;
