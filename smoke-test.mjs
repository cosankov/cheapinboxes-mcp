// Smoke test: boots the server over stdio, lists tools, calls porkbun_ping (live, read-only)
// and ci_org (verifies graceful behavior with/without a CheapInboxes key). Run: npm run smoke
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs");
const transport = new StdioClientTransport({ command: "node", args: [serverPath] });
const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`TOOLS (${tools.length}):`);
console.log(tools.map((t) => t.name).join(", "));

for (const name of ["porkbun_ping", "ci_org"]) {
  const res = await client.callTool({ name, arguments: {} });
  const text = res.content?.[0]?.text ?? "";
  console.log(`\n${name} ${res.isError ? "[ERROR]" : "[OK]"}: ${text.slice(0, 300)}`);
}

await client.close();
