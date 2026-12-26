import { verifyDiscordRequest } from "../agents/channels/vendor/discord/verify.ts";
import { gatewayModeEnabled } from "../agents/gateway/discord.ts";
import { allowed, check, type Command, command, type DiscordEnv, type Sender, snowflake } from "./policy.ts";
import { decide } from "./store.ts";
import { message, type Releases, type Reply } from "./service.ts";

export async function discord(env: DiscordEnv, channel: string, reply?: Reply) {
  check(snowflake(channel) && env.DISCORD_BOT_TOKEN, "Discord bot unavailable.");
  const components = reply?.buttons
    ? [{
      type: 1,
      components: ["confirm", "cancel"].map((action, i) => ({
        type: 2,
        style: i ? 2 : 3,
        label: i ? "Cancel" : "Confirm release",
        custom_id: `release:${action}:${reply.buttons}`,
      })),
    }]
    : [];
  const response = await fetch(`https://discord.com/api/v10/channels/${channel}${reply ? "/messages" : ""}`, {
    method: reply ? "POST" : "GET",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", Authorization: "Bot " + env.DISCORD_BOT_TOKEN },
    body: reply
      ? JSON.stringify({ content: reply.content, components, allowed_mentions: { parse: [] } })
      : undefined,
  });
  check(response.ok, "Discord request failed.");
  return await response.json();
}

const immediate = (content: string) => ({
  type: 4,
  data: { content, flags: 64, allowed_mentions: { parse: [] } },
});

// Handle only signed Discord commands. A session, model, ordinary approval,
// or inter-agent handoff has no path to this dispatcher.
export async function dispatch(service: Releases, request: Request, isMessage: boolean) {
  const env = service.environment();
  if (!env.DISCORD_PUBLIC_KEY || !snowflake(env.DISCORD_APPLICATION_ID)) return null;
  const raw = await verifyDiscordRequest(request, { publicKey: env.DISCORD_PUBLIC_KEY });
  const data = JSON.parse(raw);
  const actor = isMessage ? data.author : data.member?.user;
  if (
    !snowflake(data.id) || !snowflake(actor?.id) || actor.bot || data.webhook_id ||
    !snowflake(data.guild_id) || !snowflake(data.channel_id)
  ) return null;
  const s: Sender = {
    userId: actor.id,
    channel: data.channel_id,
    guild: data.guild_id,
    parent: data.channel?.parent_id,
  };
  let action: Command | null;
  try {
    if (isMessage) {
      if (
        !gatewayModeEnabled(env.DISCORD_GATEWAY) || !gatewayModeEnabled(env.DISCORD_MESSAGES) ||
        ![0, 19].includes(data.type) || typeof data.content !== "string"
      ) return null;
      const mention = new RegExp(`^<@!?${env.DISCORD_APPLICATION_ID}>\\s+`);
      if (!mention.test(data.content)) return null;
      action = command(data.content.replace(mention, ""));
      if (!action) return null;
      const channel = await discord(env, s.channel);
      check(channel.guild_id === s.guild, "Invalid Discord channel.");
      s.parent = channel.parent_id;
    } else {
      if (data.application_id !== env.DISCORD_APPLICATION_ID) return null;
      if (data.type === 3 && data.data?.component_type === 2) {
        const match = /^release:(confirm|cancel):([0-9a-f-]{36})$/.exec(data.data.custom_id);
        if (!match) return null;
        action = { kind: match[1] as "confirm" | "cancel", id: match[2] };
      } else if (data.type === 2 && data.data?.name === "trex") {
        const option = data.data.options?.find((o: { name: string }) => o.name === "message");
        if (typeof option?.value !== "string") return null;
        action = command(option.value);
      } else return null;
    }
    if (!action) return null;
    check(allowed(env, s), "You are not authorized to use this bot here.");
    if (action.kind === "confirm" || action.kind === "cancel") {
      const row = await decide(service.pool, env, s, action.id, action.kind === "confirm");
      return {
        type: 7,
        data: {
          content: `${row.project} ${row.tag} · ${
            action.kind === "confirm" ? "confirmed, checking main" : "cancelled"
          }`,
          components: [],
        },
      };
    }
    // Acknowledge within Discord's deadline. The only action before the
    // second interaction is a read or an expiring preview.
    void service.request(action, s, data.id)
      .catch((error) => ({ content: message(error) }))
      .then((reply) => service.post(s.channel, reply))
      .catch(() => console.warn("Claw could not post release response", data.id));
    return isMessage ? { handled: true } : immediate("Checking release request…");
  } catch (e) {
    if (isMessage) {
      if (allowed(env, s)) await service.post(s.channel, { content: message(e) });
      return { handled: true };
    }
    return immediate(message(e));
  }
}
