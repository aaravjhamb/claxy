import { createKey, listKeys, revokeKey, setShared, upsertUser } from "./auth";

const [cmd, ...args] = process.argv.slice(2);
const day = (t: number | null) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "never");

switch (cmd) {
  case "add": {
    const [email, ...rest] = args;
    if (!email || !email.includes("@")) {
      console.error('Usage: bun run keys add <email> [name]');
      process.exit(1);
    }
    const user = upsertUser(email);
    setShared(user.id, true);
    const { key, id } = createKey(user.id, rest.join(" ") || "cli");
    console.log(`Key ${id} for ${user.email}. It is shown once and not stored:\n\n  ${key}\n`);
    break;
  }
  case "list": {
    const keys = listKeys();
    if (!keys.length) console.log("No keys.");
    else
      console.table(
        keys.map((k) => ({
          id: k.id,
          owner: k.email,
          name: k.name,
          key: k.prefix + "…",
          created: day(k.created_at),
          last_used: day(k.last_used_at),
          requests: k.requests,
          tokens: k.input_tokens + k.output_tokens,
          status: k.revoked_at ? "revoked" : "active",
        })),
      );
    break;
  }
  case "revoke": {
    const id = Number(args[0]);
    if (!Number.isInteger(id)) {
      console.error("Usage: bun run keys revoke <id>");
      process.exit(1);
    }
    console.log(revokeKey(id) ? `Key ${id} revoked.` : `No active key with id ${id}.`);
    break;
  }
  default:
    console.log("Usage:\n  bun run keys add <email> [name]\n  bun run keys list\n  bun run keys revoke <id>");
}
