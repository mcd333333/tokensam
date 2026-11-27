import scheduler from "./refresh-scheduler/src/index.ts";
import { GET as refresh } from "../src/app/api/cron/refresh/route.ts";
import { GET as dexpaprika } from "../src/app/api/cron/dexpaprika/route.ts";
import { GET as exchanges } from "../src/app/api/cron/exchanges/route.ts";
import { GET as retention } from "../src/app/api/cron/retention/route.ts";
import { GET as rootdata } from "../src/app/api/cron/rootdata/route.ts";

const routes = new Map<string, (request: Request) => Promise<Response>>([
  ["/api/cron/refresh", refresh],
  ["/api/cron/dexpaprika", dexpaprika],
  ["/api/cron/exchanges", exchanges],
  ["/api/cron/retention", retention],
  ["/api/cron/rootdata", rootdata],
]);

function fetchCronRoute(request: Request): Promise<Response> {
  const route = routes.get(new URL(request.url).pathname);
  if (!route) return Promise.resolve(new Response("Not found", { status: 404 }));
  if (request.method !== "GET") {
    return Promise.resolve(new Response("Method not allowed", { status: 405, headers: { allow: "GET" } }));
  }
  return route(request);
}

export default {
  fetch: fetchCronRoute,

  scheduled(...[event, env, ctx]: Parameters<typeof scheduler.scheduled>): Promise<void> {
    const APP = { fetch: (input: string | Request, init?: RequestInit) => fetchCronRoute(new Request(input, init)) };
    return scheduler.scheduled(event, { ...env, APP }, ctx);
  },
};
