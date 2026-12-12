// Device setup page: Web Serial in Chrome or Edge. The exchanges are the same as the command-line
// tools use; protocol.js holds everything node can test.
import {
  backupFromLines, buildDate, crc32, explainUpdateReply, guessPackKind, HEADER_SIZE, LineReader, PACK_FILES, packSizes,
  parseInfo, parseVoice, readUpdateHeader, restoreCommands, VOICE_FILE, voiceSummary,
  fileSize,
} from "./protocol.js";

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const CHUNK = 4096;

let port = null;
let writer = null;
let busy = false;
let device = null;      // parseInfo() of the T-Deck's @info
let packs = { bus: 0, coach: 0 };  // sizes of the bus and coach packs on the T-Deck, 0 if none
let voice = null;       // parseVoice() of its "@voice"; null if none or not answered
let trial = false;      // a new firmware is proving itself: do not disconnect
const waiters = new Set();

// --- Messages ----------------------------------------------------------------------------------
const status = (text) => { $("status").textContent = text; };
function result(id, text, ok) {
  const el = $(id);
  el.textContent = text;
  el.className = "result" + (ok === true ? " ok" : ok === false ? " bad" : "");
}
function log(line) {
  const pre = $("log");
  pre.textContent += line + "\n";
  if (pre.textContent.length > 30000) pre.textContent = pre.textContent.slice(-20000);
}

// --- Serial link -------------------------------------------------------------------------------
function onLine(line) {
  log(line);
  for (const w of [...waiters]) w(line);
}

/** The lines starting with one of `prefixes`, up to the first for which isFinal() is true. */
function collect(prefixes, isFinal, ms) {
  return new Promise((resolve, reject) => {
    const got = [];
    const done = () => { clearTimeout(timer); waiters.delete(w); };
    const w = (line) => {
      if (!prefixes.some((p) => line.startsWith(p))) return;
      got.push(line);
      if (isFinal(line)) { done(); resolve(got); }
    };
    const timer = setTimeout(() => { done(); reject(Object.assign(new Error("timeout"), { lines: got })); }, ms);
    waiters.add(w);
  });
}
const startsWithAny = (...p) => (line) => p.some((x) => line.startsWith(x));

async function send(text) {
  await writer.write(enc.encode(text));
}

/** After "@put": true once the T-Deck says "put: ready" (it is reading), false if it refuses. Software from
 *  before December 2026 says nothing: the file then goes after 3 s, as it used to. */
async function readyToSend(ready) {
  const lines = await ready.catch(() => null);
  return !lines || lines.at(-1).startsWith("put: ready");
}

// Route and voice packs go at most this many bytes a second: the T-Deck reads them from a small queue,
// and at the cable's full speed it falls behind and loses bytes (a 2.8 MB pack failed at about 2.1 MB).
const PACK_RATE = 200000;
// Updates too (2026-12-12): sent from Chrome at full speed, a signed update failed with "fw: failed
// timeout" every time, the T-Deck writing flash as it reads; put_fw.py gets through at about
// 140 KB/s. 120 KB/s keeps under that: about 25 s for a 3 MB update.
const FW_RATE = 120000;

async function sendBytes(bytes, bar, rate = 0) {
  bar.hidden = false;
  const start = performance.now();
  for (let i = 0; i < bytes.length; i += CHUNK) {
    await writer.write(bytes.subarray(i, i + CHUNK));
    bar.value = Math.round((100 * Math.min(i + CHUNK, bytes.length)) / bytes.length);
    const ahead = rate ? ((i + CHUNK) / rate) * 1000 - (performance.now() - start) : 0;
    if (ahead > 0) await new Promise((r) => setTimeout(r, ahead));
  }
}

async function readLoop(p) {
  const dec = new TextDecoder();
  const lines = new LineReader();
  try {
    while (p.readable) {
      const reader = p.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const line of lines.push(dec.decode(value, { stream: true }))) onLine(line);
        }
      } catch {
        // a passing error (the T-Deck restarting): carry on with a fresh reader while the port lasts
      } finally {
        reader.releaseLock();
      }
      if (port !== p) return;
    }
  } finally {
    if (port === p) lost();
  }
}

function lost() {
  port = null;
  writer = null;
  device = null;
  $("device").hidden = true;
  status(trial
    ? "The T-Deck disconnected while restarting. Wait one minute, then connect again to see which version it is running."
    : "The T-Deck was disconnected.");
  trial = false;
  refresh();
}

// --- Connecting --------------------------------------------------------------------------------
// Opening the port can restart the T-Deck. Never type at it while it starts: a half-heard command
// would reach it as key presses. Wait for its start-up to finish ("ride: route pack ..."), or, if it
// says nothing for 3 s, it was already running.
async function waitUntilReady() {
  const booting = collect(["ESP-ROM", "rst:", "bring-up", "update:", "ride:", "build:"], () => true, 3000)
    .then(() => true, () => false);
  if (await booting) {
    status("The T-Deck is starting. This takes up to a minute…");
    await collect(["ride:"], startsWithAny("ride: route pack", "ride: no"), 90000).catch(() => null);
    // Then it checks its voice pack, reading nothing meanwhile: wait for its "voice:" line (a T-Deck
    // from before the voice has none, so not for long).
    await collect(["voice:"], startsWithAny("voice:"), 10000).catch(() => null);
  }
}

async function askInfo() {
  const p = collect(["info:"], startsWithAny("info: version"), 8000);
  await send("@info\n");
  const lines = await p;
  return parseInfo(lines.at(-1));
}

async function askPack() {
  const p = collect(["ls:"], startsWithAny("ls: free"), 8000);
  await send("@ls\n");
  return packSizes(await p.catch(() => []));
}

async function askVoice() {
  const p = collect(["voice:"], startsWithAny("voice:"), 5000);
  await send("@voice\n");
  return parseVoice((await p).at(-1));
}

function showDevice() {
  $("device").hidden = !device;
  if (!device) return;
  $("d-version").textContent = device.version + (device.onTrial ? " (checking itself after an update)" : "");
  $("d-built").textContent = buildDate(device.build);
  $("d-pack").textContent = packs.bus ? `On the T-Deck (${fileSize(packs.bus)})` : "None yet";
  $("d-coach").textContent = packs.coach ? `On the T-Deck (${fileSize(packs.coach)})` : "None yet";
  $("d-voice").textContent = voiceSummary(voice);
  $("d-keys").textContent = device.keys.length ? device.keys.map((k) => (k === "pc" ? "the owner's computer" : k === "ci" ? "the project's release builds" : k)).join(", ") : "nobody";
}

async function connect() {
  if (port) return;
  let p;
  try {
    p = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] });
  } catch {
    status("No T-Deck was chosen.");
    return;
  }
  try {
    await p.open({ baudRate: 115200, bufferSize: 65536 });
  } catch (e) {
    status("The T-Deck could not be opened. Close any other program using it, then try again.");
    return;
  }
  port = p;
  writer = p.writable.getWriter();
  readLoop(p);
  setBusy(true);
  try {
    status("Connected. Waiting for the T-Deck to answer…");
    await waitUntilReady();
    device = await askInfo();
    packs = await askPack();
    voice = await askVoice().catch(() => null);  // software from before speech does not answer
    showDevice();
    status(`Connected to the T-Deck, software version ${device.version}.`);
  } catch {
    status("The T-Deck did not answer. Its software may be too old for this page (before December 2026): update it once with the developer tools.");
  } finally {
    setBusy(false);
  }
}

async function disconnect() {
  if (!port || busy) return;
  if (trial && !confirm("The T-Deck is still checking its new software. Disconnecting now may make it go back to the old version. Disconnect anyway?")) return;
  const p = port;
  port = null;
  try {
    writer.releaseLock();
    await p.readable?.cancel().catch(() => {});
    await p.close();
  } catch { /* already gone */ }
  writer = null;
  device = null;
  trial = false;
  $("device").hidden = true;
  status("Disconnected. You can unplug the T-Deck.");
  refresh();
}

// --- Software update ---------------------------------------------------------------------------
let fwFile = null;

async function chooseUpdate() {
  fwFile = null;
  result("fw-result", "");
  const f = $("fw-file").files[0];
  if (!f) { $("fw-about").textContent = ""; refresh(); return; }
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    const h = readUpdateHeader(bytes);
    fwFile = { bytes, h };
    let about = `This update is version ${h.version}, built on ${buildDate(h.build)}.`;
    if (device) about += device.build > h.build ? ` It is older than the T-Deck's (${device.version}).` : device.build === h.build ? " The T-Deck already has a build from the same day." : "";
    $("fw-about").textContent = about;
  } catch (e) {
    $("fw-about").textContent = e.message;
  }
  refresh();
}

async function installUpdate() {
  if (!fwFile || !port || busy) return;
  const { bytes, h } = fwFile;
  const older = $("fw-older").checked;
  setBusy(true);
  result("fw-result", "");
  const bar = $("fw-progress");
  bar.value = 0;
  try {
    let p = collect(["fw:"], startsWithAny("fw: ready", "fw: refused"), 15000);
    await send(`@fw ${bytes.length} ${crc32(bytes).toString(16).padStart(8, "0")}${older ? " older" : ""}\n`);
    let reply = (await p).at(-1);
    if (!reply.startsWith("fw: ready")) throw new Error(explainUpdateReply(reply) ?? reply);
    p = collect(["fw:"], startsWithAny("fw: header ok", "fw: refused"), 15000);
    await writer.write(bytes.subarray(0, HEADER_SIZE));
    reply = (await p).at(-1);
    if (!reply.startsWith("fw: header ok")) throw new Error(explainUpdateReply(reply) ?? reply);
    status("Sending the update. Keep the T-Deck plugged in and this page open.");
    p = collect(["fw:"], startsWithAny("fw: ok", "fw: failed"), 240000);
    await sendBytes(bytes.subarray(HEADER_SIZE), bar, FW_RATE);
    reply = (await p).at(-1);
    if (!reply.startsWith("fw: ok")) throw new Error(explainUpdateReply(reply) ?? reply);
    // The new software runs on trial and keeps itself only after about 35 s of working normally.
    trial = true;
    status("Installed. The T-Deck is restarting and checking the new software. Keep it plugged in and leave this page open for about a minute.");
    const settled = await collect(["update:"], (l) => l.includes(" marked good") || l.includes("did not start properly"), 180000)
      .catch(() => null);
    trial = false;
    if (!settled) {
      result("fw-result", "The T-Deck did not report back. Wait a minute, then connect again to see which version it runs.", false);
    } else if (settled.at(-1).includes("marked good")) {
      result("fw-result", `The T-Deck is now running version ${h.version}.`, true);
      device = await askInfo().catch(() => device);
      showDevice();
      status(`Connected to the T-Deck, software version ${device?.version ?? h.version}.`);
    } else {
      result("fw-result", "The new software did not start properly, so the T-Deck went back to its previous version. Nothing else changed.", false);
    }
  } catch (e) {
    result("fw-result", e.message === "timeout" ? "The T-Deck stopped answering. Check the cable and try again." : e.message, false);
  } finally {
    bar.hidden = true;
    setBusy(false);
  }
}

// --- Route pack --------------------------------------------------------------------------------
async function sendPack() {
  const f = $("pack-file").files[0];
  if (!f || !port || busy) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (new TextDecoder("ascii").decode(bytes.subarray(0, 4)) !== "BCPK") {
    result("pack-result", "This file is not a route pack.", false);
    return;
  }
  // Buses (the area pack) or coaches: the T-Deck keeps both and uses the one its
  // Options ("Travelling by") choose.
  const kind = document.querySelector('input[name="pack-kind"]:checked')?.value === "coach" ? "coach" : "bus";
  setBusy(true);
  result("pack-result", "");
  const bar = $("pack-progress");
  bar.value = 0;
  try {
    const p = collect(["put:", "ride:"], startsWithAny("ride: route pack", "ride: no", "ride: saved", "put: rejected", "put: timed", "put: CRC", "put: write", "put: no"), 240000);
    const ready = collect(["put:"], startsWithAny("put: ready", "put: rejected", "put: no"), 3000);
    await send(`@put ${PACK_FILES[kind]} ${bytes.length} ${crc32(bytes).toString(16).padStart(8, "0")}\n`);
    if (!(await readyToSend(ready))) {
      p.catch(() => {});  // nothing more will come for it
      result("pack-result", "The T-Deck could not take the route pack (too big, or no room). Nothing was sent.", false);
      return;
    }
    status("Sending the route pack. Keep the T-Deck plugged in.");
    await sendBytes(bytes, bar, PACK_RATE);
    status("Sent. The T-Deck is checking and loading the route pack (up to a minute)…");
    const lines = await p;
    const loaded = lines.find((l) => l.startsWith("ride: route pack ok"));
    const saved = lines.find((l) => l.startsWith("ride: saved"));
    if (lines.some((l) => l.startsWith("put: ok")) && (loaded || saved)) {
      packs[kind] = bytes.length;
      showDevice();
      const label = kind === "coach" ? "Coach" : "Bus";
      result("pack-result", loaded ? "The T-Deck is using the new route pack."
        : `Saved. The T-Deck uses it when "Travelling by" is set to ${label} in its Options (key o).`, true);
    } else {
      result("pack-result", "The T-Deck did not accept the route pack. It is still using the one it had.", false);
    }
    status("Connected.");
  } catch {
    result("pack-result", "The T-Deck stopped answering. Check the cable and try again.", false);
  } finally {
    bar.hidden = true;
    setBusy(false);
  }
}

// --- Voice pack --------------------------------------------------------------------------------
async function sendVoice() {
  const f = $("voice-file").files[0];
  if (!f || !port || busy) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (new TextDecoder("ascii").decode(bytes.subarray(0, 4)) !== "BCVP") {
    result("voice-result", "This file is not a voice pack.", false);
    return;
  }
  setBusy(true);
  result("voice-result", "");
  const bar = $("voice-progress");
  bar.value = 0;
  try {
    // One voice pack fits beside the route packs, and a new one is saved beside the old before it
    // replaces it: the old one is taken off first. (Older software does not know the command.)
    const removed = collect(["voice:"], startsWithAny("voice: removed", "voice: no voice pack", "voice: could not"), 10000);
    await send("@voice-remove\n");
    await removed.catch(() => null);
    const put = collect(["put:"], startsWithAny("put: ok", "put: rejected", "put: timed", "put: CRC", "put: write", "put: no"), 240000);
    const said = collect(["voice:"], startsWithAny("voice: ready", "voice: voice pack refused"), 300000);
    said.catch(() => null);
    const ready = collect(["put:"], startsWithAny("put: ready", "put: rejected", "put: no"), 3000);
    await send(`@put ${VOICE_FILE} ${bytes.length} ${crc32(bytes).toString(16).padStart(8, "0")}\n`);
    if (!(await readyToSend(ready))) {
      put.catch(() => {});  // nothing more will come for it
      result("voice-result", "The T-Deck could not take the voice pack (too big, or no room). Nothing was sent.", false);
      return;
    }
    status("Sending the voice pack. Keep the T-Deck plugged in.");
    await sendBytes(bytes, bar, PACK_RATE);
    status("Sent. The T-Deck is checking the voice pack…");
    const lines = await put;
    if (!lines.some((l) => l.startsWith("put: ok"))) {
      result("voice-result", "The T-Deck did not accept the voice pack. It has no voice until one is sent.", false);
      return;
    }
    const answer = await Promise.race([said, new Promise((r) => setTimeout(() => r(null), 20000))]).catch(() => null);
    voice = answer ? parseVoice(answer.at(-1)) : null;
    showDevice();
    if (!answer) {
      result("voice-result", "Saved, but the T-Deck said nothing about it: its software may be too old to speak. Update it first.", false);
    } else if (voice?.ready) {
      result("voice-result", `The T-Deck has the new voice: ${voiceSummary(voice)}.`, voice.missing ? null : true);
    } else {
      result("voice-result", "The T-Deck refused the voice pack (it may be damaged). It has no voice until a good one is sent.", false);
    }
  } catch {
    result("voice-result", "The T-Deck stopped answering. Check the cable and try again.", false);
  } finally {
    status(port ? "Connected." : "");
    bar.hidden = true;
    setBusy(false);
  }
}

// --- Backup and restore ------------------------------------------------------------------------
async function saveBackup() {
  if (!port || busy) return;
  setBusy(true);
  try {
    const p = collect(["config:"], (l) => l === "config: end", 10000);
    await send("@config\n");
    const backup = backupFromLines(await p, device?.version ?? "");
    const blob = new Blob([JSON.stringify(backup, null, 2) + "\n"], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `t-deck-settings-${backup.made.slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    result("backup-result", `Backup saved as ${a.download}, with ${backup.named.length} named places.`, true);
  } catch {
    result("backup-result", "The T-Deck did not send its settings. Its software may be too old: update it first.", false);
  } finally {
    setBusy(false);
  }
}

async function restoreBackup() {
  const f = $("restore-file").files[0];
  if (!f || !port || busy) return;
  let cmds;
  try {
    cmds = restoreCommands(JSON.parse(await f.text()));
  } catch (e) {
    result("backup-result", e instanceof SyntaxError ? "This file is not a T-Deck settings backup." : e.message, false);
    return;
  }
  if (!confirm("This replaces the T-Deck's settings, favourite stops and named places with the ones in the backup. Continue?")) return;
  setBusy(true);
  let refused = 0;
  try {
    for (const c of cmds) {
      // The options come last and may change "Travelling by": the T-Deck then loads the other route
      // pack before it answers "@config-done", which takes a few seconds.
      const p = collect(["config:"], () => true, c === "@config-done" ? 60000 : 8000);
      await send(c + "\n");
      if ((await p)[0].includes("refused")) refused++;
    }
    result("backup-result", refused ? `Restored, except ${refused} entr${refused === 1 ? "y" : "ies"} the T-Deck could not take.` : "Settings restored.", refused === 0);
  } catch {
    result("backup-result", "The T-Deck stopped answering part-way. Connect again and restore once more.", false);
  } finally {
    setBusy(false);
  }
}

// --- Buttons -----------------------------------------------------------------------------------
function setBusy(b) {
  busy = b;
  refresh();
}

function refresh() {
  const ready = Boolean(port) && !busy;
  $("connect").disabled = Boolean(port) || busy || !("serial" in navigator);
  $("disconnect").disabled = !port || busy;
  $("fw-send").disabled = !ready || !fwFile;
  $("pack-send").disabled = !ready || !$("pack-file").files.length;
  $("voice-send").disabled = !ready || !$("voice-file").files.length;
  $("backup").disabled = !ready;
  $("restore").disabled = !ready || !$("restore-file").files.length;
}

window.addEventListener("beforeunload", (e) => {
  if (busy || trial) e.preventDefault();
});

if (!("serial" in navigator)) $("unsupported").hidden = false;
$("connect").addEventListener("click", connect);
$("disconnect").addEventListener("click", disconnect);
$("fw-file").addEventListener("change", chooseUpdate);
$("fw-send").addEventListener("click", installUpdate);
$("pack-file").addEventListener("change", () => {
  const f = $("pack-file").files[0];
  if (f) $(guessPackKind(f.name) === "coach" ? "pack-kind-coach" : "pack-kind-bus").checked = true;
  refresh();
});
$("pack-send").addEventListener("click", sendPack);
$("voice-file").addEventListener("change", refresh);
$("voice-send").addEventListener("click", sendVoice);
$("backup").addEventListener("click", saveBackup);
$("restore-file").addEventListener("change", refresh);
$("restore").addEventListener("click", restoreBackup);
refresh();
