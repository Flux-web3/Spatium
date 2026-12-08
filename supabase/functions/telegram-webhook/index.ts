// SPATIUM Telegram webhook intake: Supabase Edge Function entry point (see handler.ts and
// deploy/supabase/README.md). Deployed with verify_jwt = false: Telegram cannot send a Supabase JWT; the
// request is authorized by the webhook secret, checked in the database.
import { createWebhookHandler, restIntake, serviceAuth } from "./handler.ts";

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response>): unknown };

const supabaseUrl = Deno.env.get("SUPABASE_URL");
if (supabaseUrl === undefined || supabaseUrl === "") throw new Error("SUPABASE_URL is not set");

const handler = createWebhookHandler({
  intake: restIntake(supabaseUrl, serviceAuth(name => Deno.env.get(name))),
  log: (event, detail) => console.log(JSON.stringify({ ts: new Date().toISOString(), event, service: "spatium-telegram-webhook", ...detail }))
});

Deno.serve(handler);
