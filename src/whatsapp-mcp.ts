import { sendWhatsApp, gowa } from "./channels/whatsapp";

const version = "1.0.0";
const tools = [
  {
    name: "send_message",
    description: "Send one WhatsApp message to one person. Requires a fresh owner approval for every call.",
    inputSchema: {
      type: "object",
      properties: { phone: { type: "string", description: "Full international number or WhatsApp JID" }, message: { type: "string" } },
      required: ["phone", "message"], additionalProperties: false,
    },
  },
  {
    name: "send_contact",
    description: "Send one contact card to a WhatsApp recipient. This does not add a contact to the owner's address book. Requires fresh owner approval for every call.",
    inputSchema: {
      type: "object",
      properties: { phone: { type: "string" }, contact_name: { type: "string" }, contact_phone: { type: "string" } },
      required: ["phone", "contact_name", "contact_phone"], additionalProperties: false,
    },
  },
];

function text(value: unknown, key: string, limit = 10000): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`${key} must be a non-empty string under ${limit} characters`);
  return value.trim();
}

function jid(value: unknown, key: string): string {
  const phone = text(value, key, 40);
  const normalized = phone.includes("@") ? phone : `${phone}@s.whatsapp.net`;
  if (!/^\+?\d{5,20}@s\.whatsapp\.net$/.test(normalized)) throw new Error(`${key} must be a personal WhatsApp number, not a group`);
  return normalized;
}

async function callTool(name: string, args: any): Promise<string> {
  if (name === "send_message") {
    await sendWhatsApp(jid(args?.phone, "phone"), text(args?.message, "message"));
    return "WhatsApp message sent.";
  }
  if (name === "send_contact") {
    const response = await gowa("/send/contact", {
      phone: jid(args?.phone, "phone"),
      contact_name: text(args?.contact_name, "contact_name", 200),
      contact_phone: jid(args?.contact_phone, "contact_phone"),
    });
    if (!response.ok) throw new Error(`WhatsApp contact-card send failed (${response.status})`);
    return "WhatsApp contact card sent. It was not added to the owner's address book.";
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handle(message: any): Promise<any> {
  if (message.method === "initialize") return {
    protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "claudebun-whatsapp", version },
  };
  if (message.method === "ping") return {};
  if (message.method === "tools/list") return { tools };
  if (message.method === "tools/call") {
    try { return { content: [{ type: "text", text: await callTool(message.params?.name, message.params?.arguments ?? {}) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text", text: String(error) }] }; }
  }
  if (message.method?.startsWith("notifications/")) return null;
  throw new Error(`Unsupported method: ${message.method}`);
}

async function main() {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let request: any;
      try {
        request = JSON.parse(line);
        const result = await handle(request);
        if (request.id !== undefined && result !== null) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
      } catch (error) {
        if (request?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: String(error) } }) + "\n");
      }
    }
  }
}

void main();
