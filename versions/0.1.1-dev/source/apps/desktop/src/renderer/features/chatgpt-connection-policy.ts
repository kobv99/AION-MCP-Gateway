/**
 * AION exposes OpenAI Secure MCP Tunnel as its only ChatGPT connection route.
 * Legacy Remote MCP services stay in the codebase for compatibility, but are
 * hidden from the ChatGPT setup UI and are not auto-started by the desktop app.
 */
export const REMOTE_MCP_CHATGPT_ROUTE_ENABLED = false;
