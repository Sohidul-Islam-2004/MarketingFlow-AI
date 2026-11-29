// Sending Messenger and Instagram messages to customers. Both go through the connected Facebook Page
// (an Instagram chat keeps its Page id in conv.pageId).
// Two kinds of chats never go through Facebook: test chats ("sim_…") and the chat on the shop's own website
// ("web_…", js widget.js): their messages are only saved here, and the website asks for them.
const { SocialAccount } = require("../models");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");

const REPLY_WINDOW = 24 * 3600e3; // Meta only allows replies within 24h of the customer's last message

const isSimulator = (conv) => String(conv.psid).startsWith("sim_");
const isWhatsApp = (conv) => String(conv.psid).startsWith("wa_"); // wa_8801712345678
const isWebsite = (conv) => String(conv.psid).startsWith("web_");
const offFacebook = (conv) => isSimulator(conv) || isWebsite(conv); // nothing to send to Meta
const canReply = (conv) => offFacebook(conv) || (!!conv.lastCustomerAt && Date.now() - new Date(conv.lastCustomerAt) < REPLY_WINDOW);

// Adds a message to the conversation (keeps the last 300)
function addMessage(conv, from, text, extra = {}) {
  conv.messages.push({ from, text: String(text || "").slice(0, 4000) || "(empty)", at: new Date(), ...extra });
  if (conv.messages.length > 300) conv.messages.splice(0, conv.messages.length - 300);
  if (from !== "system") conv.lastMessage = String(text).slice(0, 200);
  return conv.messages[conv.messages.length - 1];
}

async function pageOf(org, pageId) {
  const page = await SocialAccount.findOne({ organizationId: org, platform: "Facebook", ...(pageId ? { accountId: pageId } : {}) }).select("+accessToken");
  if (!page) throw fail(400, "Facebook Page is not connected");
  return page;
}

// Sends text. quickReplies = ["✅ Confirm", "✏️ Change"] shows buttons under the message.
async function sendText(org, conv, text, quickReplies = []) {
  if (offFacebook(conv)) return {};
  if (!canReply(conv)) throw fail(400, "The 24-hour reply window is closed. Meta only lets you answer after the customer messages again.");
  if (isWhatsApp(conv)) return require("../platform/notifications").whatsapp(org, { to: conv.psid.slice(3), body: [text, ...quickReplies.map((q) => `▫️ ${q}`)].join("\n") });
  const page = await pageOf(org, conv.pageId);
  const message = { text: String(text).slice(0, conv.channel === "Instagram" ? 1000 : 2000) };
  if (quickReplies.length) message.quick_replies = quickReplies.map((t) => ({ content_type: "text", title: t.slice(0, 20), payload: t }));
  return graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: { recipient: { id: conv.psid }, messaging_type: "RESPONSE", message } });
}

// Sends a photo. url must be a public https address (Facebook / Instagram download it from there).
async function sendImage(org, conv, url) {
  if (offFacebook(conv)) return {};
  if (!canReply(conv)) throw fail(400, "The 24-hour reply window is closed. Meta only lets you answer after the customer messages again.");
  if (!/^https:\/\//.test(url || "")) throw fail(400, "Photos can only be sent when the site has a public https address (PUBLIC_BASE_URL in .env)");
  const page = await pageOf(org, conv.pageId);
  const message = { attachment: { type: "image", payload: { url, ...(conv.channel === "Instagram" ? {} : { is_reusable: true }) } } };
  return graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: { recipient: { id: conv.psid }, messaging_type: "RESPONSE", message } });
}

// Shows "seen" + the typing dots to the customer while the AI thinks. Never throws.
function showTyping(org, conv) {
  if (offFacebook(conv) || isWhatsApp(conv)) return;
  pageOf(org, conv.pageId)
    .then(async (page) => {
      const send = (sender_action) => graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: { recipient: { id: conv.psid }, sender_action } });
      await send("mark_seen");
      await send("typing_on");
    })
    .catch(() => {});
}

// Bot/agent message: saved in the chat even if sending fails (the error is shown in the inbox)
async function reply(org, conv, from, text, quickReplies = []) {
  const msg = addMessage(conv, from, text, quickReplies.length ? { buttons: quickReplies.slice(0, 13) } : {});
  try {
    const r = await sendText(org, conv, text, quickReplies);
    msg.mid = r.message_id || null;
  } catch (e) {
    msg.error = e.message;
  }
  return msg;
}

// A photo from the AI or the shop: saved in the chat even if sending fails (the error is shown in the inbox).
// image = the path the Inbox shows ("/photos/x"), publicUrl = the address Facebook downloads.
async function replyPhoto(org, conv, from, { image, publicUrl, caption = "📷 Photo" }) {
  const msg = addMessage(conv, from, caption, { image });
  try {
    const r = await sendImage(org, conv, publicUrl);
    msg.mid = r.message_id || null;
  } catch (e) {
    msg.error = e.message;
  }
  return msg;
}

// Messages from the same customer are handled one at a time (no double replies)
const queues = new Map();
function oneAtATime(key, task) {
  const run = (queues.get(key) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(key, run);
  run.finally(() => queues.get(key) === run && queues.delete(key)).catch(() => {});
  return run;
}

module.exports = { isWhatsApp, isSimulator, isWebsite, offFacebook, canReply, addMessage, pageOf, sendText, sendImage, reply, replyPhoto, showTyping, oneAtATime };
