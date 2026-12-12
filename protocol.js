// The setup page's side of the T-Deck's serial commands. No browser APIs here: node tests it
// (tests/protocol.test.mjs).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32 as zlib computes it (the T-Deck's @put and @fw check). */
export function crc32(bytes, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const HEADER_SIZE = 160;

function text(bytes) {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  return new TextDecoder("ascii").decode(bytes.subarray(0, end));
}

/** The readable part of a signed update file's header. Throws when it is not one. */
export function readUpdateHeader(bytes) {
  if (bytes.length < HEADER_SIZE) throw new Error("This file is too short to be a software update.");
  if (text(bytes.subarray(0, 4)) !== "BCUP") throw new Error("This file is not a software update for the T-Deck.");
  const v = new DataView(bytes.buffer, bytes.byteOffset, HEADER_SIZE);
  const h = {
    format: v.getUint16(4, true),
    kind: v.getUint16(6, true),
    size: v.getUint32(8, true),
    build: v.getUint32(12, true),
    version: text(bytes.subarray(48, 72)),
    board: text(bytes.subarray(72, 88)),
    keyId: [...bytes.subarray(88, 96)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  };
  if (h.format !== 1 || h.kind !== 1) throw new Error("This update file is a kind this page does not know.");
  if (h.board !== "tdeck-plus") throw new Error(`This update is for "${h.board}", not the T-Deck Plus.`);
  if (bytes.length !== HEADER_SIZE + h.size) throw new Error("This update file is incomplete.");
  return h;
}

/** "9 December 2026" from a build number (its commit time, UTC seconds). */
export function buildDate(build) {
  return new Date(build * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
}

/** "info: version 6434b5e build 1796818894 board tdeck-plus slot app1 (on trial) keys pc ci" */
export function parseInfo(line) {
  const m = /^info: version (\S+) build (\d+) board (\S+) slot (\S+)( \(on trial\))? keys ?(.*)$/.exec(line.trim());
  if (!m) return null;
  return { version: m[1], build: Number(m[2]), board: m[3], slot: m[4], onTrial: Boolean(m[5]), keys: m[6].split(" ").filter(Boolean) };
}

const REASONS = {
  size: "The file's size is wrong for a software update.",
  magic: "The file is not a software update.",
  format: "The update is in a format this T-Deck does not know. It may need an older update first.",
  kind: "The file is not a software update for this part of the T-Deck.",
  board: "The update is for a different device.",
  "too big": "The update is too big for this T-Deck.",
  key: "The update was not signed by anyone this T-Deck trusts. Nothing was changed.",
  signature: "The update's signature does not match: the file has been changed or damaged. Nothing was changed.",
  older: "This update is older than the software already on the T-Deck. Tick \"Allow an older version\" to go back on purpose.",
  timeout: "The T-Deck stopped receiving. Check the cable and try again. Nothing was changed.",
  crc: "The file was damaged on the way. Try again. Nothing was changed.",
  hash: "The update did not arrive exactly as signed. Try again. Nothing was changed.",
  image: "The T-Deck found a fault in the update itself. Nothing was changed.",
  flash: "The T-Deck could not write the update. Nothing was changed.",
};

/** A sentence for "fw: refused <reason>" or "fw: failed <reason>". */
export function explainUpdateReply(line) {
  const m = /^fw: (refused|failed) (.+?)( \(.*\))?$/.exec(line.trim());
  if (!m) return null;
  return REASONS[m[2]] ?? `The T-Deck refused the update (${m[2]}). Nothing was changed.`;
}

/** Splits a stream of text into lines (the T-Deck ends lines with CR LF or LF). */
export class LineReader {
  constructor() {
    this.buf = "";
  }
  push(chunk) {
    this.buf += chunk;
    const out = [];
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      out.push(this.buf.slice(0, i).replace(/\r$/, ""));
      this.buf = this.buf.slice(i + 1);
    }
    return out;
  }
}

// --- Backup and restore: the T-Deck's "@config" lines --------------------------------------------
// "config: opts <text>", "config: favs <codes;codes>", "config: assist <text>", "config: live on|off",
// "config: named <name|codes|place>" (one per favourite), then "config: end". No Wi-Fi details.

export const MAX_COMMAND = 300;  // the T-Deck reads at most 300 characters of a command line

export function backupFromLines(lines, firmware = "", made = new Date()) {
  const b = { format: "device-setup-backup", version: 1, made: made.toISOString(), firmware, settings: "", favs: "", named: [], assist: "", live: false };
  for (const line of lines) {
    const m = /^config: (\w+) ?(.*)$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "opts") b.settings = value;
    else if (key === "favs") b.favs = value;
    else if (key === "assist") b.assist = value;
    else if (key === "live") b.live = value === "on";
    else if (key === "named" && value) b.named.push(value);
  }
  return b;
}

/** The commands that put a backup back, in order. Throws when the file is not a backup. */
export function restoreCommands(backup) {
  if (!backup || backup.format !== "device-setup-backup" || backup.version !== 1)
    throw new Error("This file is not a T-Deck settings backup.");
  const clean = (s) => String(s ?? "").replace(/[\r\n]/g, " ");
  const cmds = ["@config-set favs " + clean(backup.favs), "@config-set assist " + clean(backup.assist),
    "@config-set live " + (backup.live ? "on" : "off"), "@config-named-clear"];
  for (const n of backup.named ?? []) cmds.push("@config-named-add " + clean(n));
  // The options last: "Travelling by" (bus or coach) may load the other route pack, a few seconds
  // in which the T-Deck reads nothing more.
  cmds.push("@config-set opts " + clean(backup.settings), "@config-done");
  const long = cmds.find((c) => c.length > MAX_COMMAND);
  if (long) throw new Error("One entry in this backup is too long for the T-Deck.");
  return cmds;
}

// --- Route packs ---------------------------------------------------------------------------------
// The T-Deck holds the area pack and the coach pack, and follows the one "Travelling by" chooses
// (its Options, key o). A pack sent under the other name is saved for later.
/** A file's size for people: under 1 MB in whole KB (a 34 KB coach pack read "0.0 MB"), else MB to one place. */
export function fileSize(bytes) {
  return bytes < 999_500 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

export const PACK_FILES = Object.freeze({ bus: "pack.bcpk", coach: "coaches.bcpk" });

/** The kind a file's name suggests ("bus" or "coach"): packgen's coach packs are named coaches*.bcpk. */
export function guessPackKind(fileName) {
  return /coach/i.test(String(fileName ?? "")) ? "coach" : "bus";
}

/** Both packs' sizes from "@ls" lines ("ls: /pack.bcpk 2883584"); 0 for one not there. */
export function packSizes(lines) {
  const sizes = { bus: 0, coach: 0 };
  for (const l of lines) {
    const m = /^ls: \/?(\S+) (\d+)$/.exec(String(l).trim());
    if (m && m[1] === PACK_FILES.bus) sizes.bus = Number(m[2]);
    if (m && m[1] === PACK_FILES.coach) sizes.coach = Number(m[2]);
  }
  return sizes;
}

// --- Voice pack ----------------------------------------------------------------------------------
// The spoken words (ending .bcvp): one on the T-Deck at a time. Its "@voice" answer says what it holds
// and whether every name in the route pack it follows has a clip (stops are added and renamed).
export const VOICE_FILE = "voice.bcvp";

/** "@voice"'s answer, read; null for a line that is not one. `missing`: the route pack's names with no
 *  clip (0 when every one has one, null when the T-Deck did not say). */
export function parseVoice(line) {
  const s = String(line ?? "").trim();
  if (!s.startsWith("voice: ")) return null;
  const m = /^voice: ready, (\d+) clips, voice (\S+), (\d+) kbit\/s, made (\S+)/.exec(s);
  if (!m) return { ready: false, text: s.slice(7) };
  const miss = /; (\d+) names? in the route pack with no clip/.exec(s);
  return {
    ready: true, clips: Number(m[1]), voice: m[2], kbps: Number(m[3]), made: m[4],
    missing: miss ? Number(miss[1]) : s.includes("every name in the route pack has a clip") ? 0 : null,
  };
}

/** What the page shows for the T-Deck's voice. */
export function voiceSummary(v) {
  if (!v || (!v.ready && v.text.startsWith("no voice pack"))) return "None yet";
  if (!v.ready) return `Not usable (${v.text})`;
  let s = `${v.clips.toLocaleString("en-GB")} clips, ${v.kbps} kbit/s, made ${v.made}`;
  if (v.missing === 0) s += "; every stop in its route pack can be said";
  else if (v.missing) s += `; ${v.missing} name${v.missing === 1 ? "" : "s"} in its route pack cannot be said yet: make the voice pack again`;
  return s;
}
