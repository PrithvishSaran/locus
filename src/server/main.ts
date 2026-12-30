import { serve } from "@hono/node-server";
import { config } from "./config";
import { Kernel } from "./kernel";
import { createApp } from "./http";

const kernel = new Kernel();
kernel.startProbing();
const app = createApp(kernel);

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  kernel.log(`listening on http://127.0.0.1:${info.port}, model server ${config.llm.baseUrl}, data in ${config.dataDir}`);
  kernel.warmUp();
});

const shutdown = () => {
  kernel.stop();
  server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
