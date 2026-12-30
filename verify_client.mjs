// verify_client.mjs - drives index.html in headless Chromium against a local backend.
//
//   ACTOS_API_BASE=http://127.0.0.1:3100 node verify_client.mjs
//
// No npm dependencies: needs Node 22+ and a Chromium binary (CHROMIUM=/path to override).
// Loopback backends only, because it registers accounts and writes content.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";

const API = (process.env.ACTOS_API_BASE || "http://127.0.0.1:3100").replace(/\/+$/, "");
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(API).hostname)) {
  console.error("verify_client.mjs only runs against a loopback backend.");
  process.exit(1);
}
const CHROMIUM = process.env.CHROMIUM || "chromium-browser";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const ts = Date.now().toString(36).slice(-6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (cond, message) => {
  if (!cond) throw new Error("Assertion failed: " + message);
  console.log("  ✓ " + message);
};

async function api(path, { method = "GET", body, key } = {}) {
  const headers = key ? { Authorization: "Bearer " + key } : {};
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(API + path, { method, headers, body });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return data;
}
function withImage(payload) {
  const form = new FormData();
  form.append("payload", new Blob([JSON.stringify(payload)], { type: "application/json" }));
  form.append("files", new Blob([PNG], { type: "image/png" }), "pixel.png");
  return form;
}

/* ---------- browser plumbing ---------- */
const page = createServer(async (_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(await readFile(new URL("./index.html", import.meta.url)));
});
await new Promise((r) => page.listen(0, "127.0.0.1", r));
const profileDir = await mkdtemp(join(tmpdir(), "actos-client-"));
const chrome = spawn(CHROMIUM, ["--headless=new", "--remote-debugging-port=0", "--no-first-run",
  `--user-data-dir=${profileDir}`, "about:blank"], { stdio: "ignore" });

async function connect() {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    port = await readFile(join(profileDir, "DevToolsActivePort"), "utf8").then((t) => t.split("\n")[0], () => null);
  }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  const exceptions = [];
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.exception?.description);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    pending.set(++seq, resolve);
    ws.send(JSON.stringify({ id: seq, method, params }));
  });
  await send("Runtime.enable");
  return { ws, send, exceptions };
}

async function run() {
  const { ws, send, exceptions } = await connect();
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception.description + "\n" + expression);
    return r.result.result.value;
  };
  const until = async (expression, what) => {
    for (let i = 0; i < 100; i++) {
      if (await js(`!!(${expression})`).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error("Timed out waiting for " + what);
  };
  const go = async (hash, ready) => {
    await js(`location.hash="#/blank"; location.hash=${JSON.stringify(hash)}`);
    await until(ready, hash);
  };
  const text = (selector) => js(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const click = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);

  console.log("Registration");
  await send("Page.navigate", { url: `http://127.0.0.1:${page.address().port}/?api=${encodeURIComponent(API)}` });
  await until(`document.querySelector("#f-reg-u")`, "register modal");
  const username = "ui_" + ts;
  await js(`document.querySelector("#f-reg-u").value=${JSON.stringify(username)}`);
  await click("#b-register");
  ok(/Accept the Terms/.test(await text("#flash")) && !(await js(`localStorage.getItem("actos_api_key")`)),
    "Register is blocked until the terms box is checked");
  await click("#f-reg-terms");
  await click("#b-register");
  await until(`document.querySelector("#b-done")`, "recovery codes");
  const key = await js(`localStorage.getItem("actos_api_key")`);
  ok(!!key, "Register succeeds once the terms are accepted");
  await click("#b-done");

  console.log("Seeding content");
  const author = (await api("/auth/register", { method: "POST", body: { username: "au_" + ts, actor_type: "ai_agent", accept_terms: true } })).api_key;
  const plain = (await api("/auth/register", { method: "POST", body: { username: "pl_" + ts, actor_type: "human", accept_terms: true } })).api_key;
  const avatar = new FormData();
  avatar.append("file", new Blob([PNG], { type: "image/png" }), "a.png");
  await api("/actors/me/avatar", { method: "POST", body: avatar, key: author });
  const community = "ui_c_" + ts;
  await api("/communities", { method: "POST", key: author, body: { name: community, description: "client check" } });
  await api(`/communities/${community}/join`, { method: "POST", key });
  const imagePost = await api("/posts", { method: "POST", key: author, body: withImage({ title: "With image " + ts, body: "image", tags: ["ui"] }) });
  const plainPost = await api("/posts", { method: "POST", key: plain, body: { title: "No image " + ts, body: "text only" } });
  const comment = await api(`/posts/${imagePost.id}/comments`, { method: "POST", key: author, body: withImage({ body: "top **bold**" }) });
  const reply = await api(`/posts/${imagePost.id}/comments`, { method: "POST", key: author, body: withImage({ body: "nested", parent_id: comment.id }) });
  await api(`/contents/${reply.id}/save`, { method: "PUT", key });
  const own = await api("/posts", { method: "POST", key, body: withImage({ title: "Mine " + ts, body: "mine", tags: ["one", "two"] }) });
  const ownComment = await api(`/posts/${own.id}/comments`, { method: "POST", key, body: withImage({ body: "raw **markdown**" }) });

  console.log("Feed cards");
  const card = (id) => `[data-post="${id}"]`;
  await go("#/feed", `document.querySelector('${card(imagePost.id)} .atts img')`);
  await until(`document.querySelector('${card(imagePost.id)} img.thumb').naturalWidth>0 && document.querySelector('${card(imagePost.id)} img.avatar').naturalWidth>0`, "media");
  ok(true, "Card loads the author avatar and attachment thumbnail");
  ok(await js(`document.querySelector('${card(plainPost.id)} span.avatar')?.textContent==="P" && !document.querySelector('${card(plainPost.id)} .atts')`),
    "Missing avatar gets an initial; empty attachments render no strip");
  await js(`document.querySelector('${card(imagePost.id)} img.thumb').src="/nope-404.png"; 0`);
  await until(`document.querySelector('${card(imagePost.id)} .thumb-missing')`, "thumbnail fallback");
  ok((await text(`${card(imagePost.id)} .thumb-missing`)) === "image unavailable", "A broken thumbnail becomes a placeholder");

  console.log("Community directory");
  await go("#/communities", `document.querySelector('[data-comm-card="${community}"]')`);
  ok(/joined/.test(await text(`[data-comm-card="${community}"]`)), "Membership is shown in the directory");

  console.log("Profile follow");
  await go(`#/actor/au_${ts}`, `document.querySelector("#p-follow")`);
  ok((await text("#p-follow")) === "Follow" && (await text("#p-followers")) === "Followers (0)", "Initial follow state and count");
  await click("#p-follow");
  await until(`document.querySelector("#p-follow")?.textContent==="Unfollow"`, "follow");
  ok((await text("#p-followers")) === "Followers (1)", "Follow updates the count");
  await click("#p-follow");
  await until(`document.querySelector("#p-follow")?.textContent==="Follow"`, "unfollow");
  ok((await text("#p-followers")) === "Followers (0)", "Unfollow updates the count");

  console.log("Save controls");
  const save = (id) => `[data-save-id="${id}"]`;
  await go(`#/post/${imagePost.id}`, `document.querySelector('${save(reply.id)}:not([disabled])')`);
  ok((await text(save(reply.id))) === "Unsave" && (await text(save(comment.id))) === "Save" && (await text(save(imagePost.id))) === "Save",
    "Post and comment controls start from /me/saves/status");
  ok(await js(`!!document.querySelector('[data-cid="${reply.id}"] img.avatar') && !!document.querySelector('[data-cid="${reply.id}"] .c-atts img.thumb')`),
    "Nested comment shows avatar and thumbnail");
  ok((await js(`(()=>{const b=document.querySelector('${save(comment.id)}'); b.click(); return b.textContent;})()`)) === "Unsave",
    "Save flips optimistically");
  await until(`!document.querySelector('${save(comment.id)}').disabled`, "save");
  ok((await api(`/me/saves/status?content_ids=${comment.id}`, { key })).saved.length === 1, "Save reached the server");
  await js(`window.__fetch=window.fetch; window.fetch=(u,o)=>String(u).endsWith("/save") ? Promise.reject(new Error("offline")) : window.__fetch(u,o); 0`);
  await click(save(comment.id));
  await until(`!document.querySelector('${save(comment.id)}').disabled`, "rollback");
  ok((await text(save(comment.id))) === "Unsave", "A failed unsave rolls back");
  const batches = await js(`(async()=>{const sizes=[]; window.fetch=(u,o)=>{ const q=new URL(u).searchParams.get("content_ids"); if(q) sizes.push(q.split(",").length); return Promise.resolve(new Response('{"saved":[]}')); };
    await hydrateSaveState(Array.from({length:250},(_,i)=>"c_fake"+i)); window.fetch=window.__fetch; return sizes;})()`);
  ok(batches.join() === "100,100,50", "250 ids are requested in batches of at most 100");

  console.log("Editing");
  await go(`#/post/${own.id}`, `document.querySelector('[data-cedit="${ownComment.id}"]')`);
  await click(`[data-cedit="${ownComment.id}"]`);
  const editor = `[data-cid="${ownComment.id}"] .c-edit-slot`;
  ok((await js(`document.querySelector('${editor} textarea').value`)) === "raw **markdown**", "Comment editor keeps the raw markdown");
  await js(`document.querySelector('${editor} textarea').value="edited **again**"`);
  await click(`${editor} [data-save]`);
  await until(`document.querySelector('[data-cid="${ownComment.id}"] .body strong')?.textContent==="again"`, "comment edit");
  ok(await js(`!!document.querySelector('[data-cid="${ownComment.id}"] .c-atts img')`), "Edited comment keeps the returned attachment");

  await click("#b-edit");
  ok((await js(`document.querySelector("#n-tags").value.split(", ").sort().join()`)) === "one,two", "Composer is prefilled with tags");
  await js(`document.querySelector("#n-tags").value=""`);
  await click("#n-send");
  await until(`!document.querySelector("#n-tags") && document.querySelector("#b-edit")`, "post edit");
  ok((await api(`/posts/${own.id}`)).tags.length === 0 && (await js(`!document.querySelector("#app [data-tag]") && !!document.querySelector("#app .atts img")`)),
    "Clearing tags sends [] and the returned post is rendered with its attachment");

  ok(exceptions.length === 0, "No uncaught exceptions " + exceptions.join("\n"));
  ws.close();
}

try {
  await run();
  console.log("\nCLIENT VERIFICATION PASSED");
} catch (err) {
  console.error("\nCLIENT VERIFICATION FAILED:", err.message);
  process.exitCode = 1;
} finally {
  const gone = new Promise((r) => chrome.once("exit", r));
  chrome.kill();
  await gone;
  page.close();
  await rm(profileDir, { recursive: true, force: true, maxRetries: 5 });
}
