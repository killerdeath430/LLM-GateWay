/**
 * GET /v1/models (OpenAI-compatible list): every name a client may send as `model`, i.e. the
 * aliases from config/models.yaml followed by the exact "<provider>/<model>" ids.
 *
 * `created` is 0: these are gateway routes, not models with a release date, and OpenAI clients
 * only need the field to exist as an integer.
 */
import type { FastifyInstance } from "fastify";
import { type GatewayConfig, listModels } from "../config/models.js";

export function registerModels(app: FastifyInstance, cfg: GatewayConfig): void {
  app.get("/v1/models", () => ({
    object: "list",
    data: listModels(cfg).map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: m.ownedBy,
    })),
  }));
}
