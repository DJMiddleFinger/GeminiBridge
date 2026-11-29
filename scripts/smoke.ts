// Keyless-auth proof: ask Gemini one question directly (no MCP).
//   npm run build && node dist/scripts/smoke.js "say hello in one word"
import { GeminiClient } from "../src/gemini/client.js";

async function main() {
  const prompt = process.argv.slice(2).join(" ") || "say hello in one word";
  const client = new GeminiClient();
  const reply = await client.ask(prompt);
  console.log(reply.text);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
