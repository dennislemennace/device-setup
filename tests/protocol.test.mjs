// node --test 'tests/*.test.mjs'  (from the page's folder)
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  backupFromLines, buildDate, crc32, explainUpdateReply, HEADER_SIZE, LineReader, MAX_COMMAND, parseInfo,
  readUpdateHeader, restoreCommands, PACK_FILES, guessPackKind, packSizes, parseVoice, voiceSummary, VOICE_FILE,
  fileSize,
} from "../protocol.js";

// The update-file manifest the device's own tests share.
const MANIFEST_HEX =
  "4243555001000100e304000000f1536529d531a94abfd7549164cdf15e451bc66b46ca8279f9fa8d2a2d14544132907b" +
  "746573743100000000000000000000000000000000000000746465636b2d706c7573000000000000";

function updateFile(payloadSize = 1251) {
  const bytes = new Uint8Array(HEADER_SIZE + payloadSize);
  bytes.set(Uint8Array.from(MANIFEST_HEX.match(/../g).map((h) => parseInt(h, 16))));
  bytes.set([0x30, 0x97, 0xe2, 0xde, 0xe2, 0xcb, 0x4a, 0x34], 88);
  return bytes;
}

test("CRC-32 is zlib's, and chains", () => {
  const data = new TextEncoder().encode("123456789");
  assert.equal(crc32(data), 0xcbf43926);
  assert.equal(crc32(data.subarray(4), crc32(data.subarray(0, 4))), 0xcbf43926);
});

test("an update file's header: version, build, board and key", () => {
  const h = readUpdateHeader(updateFile());
  assert.deepEqual([h.version, h.build, h.board, h.size, h.keyId], ["test1", 1700000000, "tdeck-plus", 1251, "3097e2dee2cb4a34"]);
  assert.equal(buildDate(1700000000), "14 November 2023");
  assert.throws(() => readUpdateHeader(updateFile().subarray(0, 100)), /too short/);
  assert.throws(() => readUpdateHeader(updateFile().subarray(0, 1000)), /incomplete/);
  const other = updateFile();
  other[72] = "x".charCodeAt(0);
  assert.throws(() => readUpdateHeader(other), /not the T-Deck Plus/);
  const png = updateFile();
  png[0] = 0x89;
  assert.throws(() => readUpdateHeader(png), /not a software update/);
});

test("@info is read, on trial or not", () => {
  assert.deepEqual(parseInfo("info: version 6434b5e+ build 1796818894 board tdeck-plus slot app1 keys pc"),
    { version: "6434b5e+", build: 1796818894, board: "tdeck-plus", slot: "app1", onTrial: false, keys: ["pc"] });
  assert.equal(parseInfo("info: version a build 1 board tdeck-plus slot app0 (on trial) keys pc ci").onTrial, true);
  assert.equal(parseInfo("info: last update rolled back from x"), null);
});

test("every refusal the T-Deck can give has a plain sentence, and says nothing was changed where true", () => {
  for (const w of ["key", "signature", "timeout", "crc", "hash", "image", "flash"])
    assert.match(explainUpdateReply(`fw: failed ${w}`), /Nothing was changed/);
  assert.match(explainUpdateReply("fw: refused older"), /older/);
  assert.match(explainUpdateReply("fw: failed flash (Bad Size Given)"), /could not write/);
  assert.equal(explainUpdateReply("fw: ok 1, restarting"), null);
});

test("lines are split across chunks, CR LF or LF", () => {
  const r = new LineReader();
  assert.deepEqual(r.push("fw: rea"), []);
  assert.deepEqual(r.push("dy\r\nfw: header ok a 1\nupd"), ["fw: ready", "fw: header ok a 1"]);
  assert.deepEqual(r.push("ate: x\n"), ["update: x"]);
});

test("a backup is made from @config's lines and put back with short commands", () => {
  const lines = ["config: opts theme=1;size=0", "config: favs 1001;1002,1003", "config: assist ", "config: live on",
    "config: named Home|1001|Somewhere", "config: named Work|1002,1003|Elsewhere", "config: end", "ride: noise"];
  const b = backupFromLines(lines, "6434b5e", new Date(Date.UTC(2026, 11, 9, 12)));
  assert.equal(b.format, "device-setup-backup");
  assert.equal(b.made, "2026-12-09T12:00:00.000Z");
  assert.deepEqual([b.settings, b.favs, b.assist, b.live, b.named.length], ["theme=1;size=0", "1001;1002,1003", "", true, 2]);
  assert.ok(!JSON.stringify(b).toLowerCase().includes("wifi"));
  const cmds = restoreCommands(JSON.parse(JSON.stringify(b)));
  // The options go last: "Travelling by" may load the other route pack, which takes a few seconds.
  assert.deepEqual(cmds, ["@config-set favs 1001;1002,1003", "@config-set assist ",
    "@config-set live on", "@config-named-clear", "@config-named-add Home|1001|Somewhere",
    "@config-named-add Work|1002,1003|Elsewhere", "@config-set opts theme=1;size=0", "@config-done"]);
  assert.throws(() => restoreCommands({ format: "something else" }), /not a T-Deck settings backup/);
  assert.throws(() => restoreCommands({ ...b, assist: "x".repeat(MAX_COMMAND) }), /too long/);
  // a line break in a backup edited by hand cannot start a second command
  assert.ok(restoreCommands({ ...b, assist: "a\n@wifi-forget" }).every((c) => !c.includes("\n")));
});

test("route packs: the bus and coach packs by name, and both sizes from @ls", () => {
  assert.equal(PACK_FILES.bus, "pack.bcpk");
  assert.equal(PACK_FILES.coach, "coaches.bcpk");
  assert.equal(guessPackKind("coaches.bcpk"), "coach");
  assert.equal(guessPackKind("Coaches-2026-12.bcpk"), "coach");
  assert.equal(guessPackKind("area-2026-12.bcpk"), "bus");
  assert.equal(guessPackKind(undefined), "bus");
  const ls = ["ls: /pack.bcpk 2883584", "ls: boot.csv 812", "ls: /coaches.bcpk 34816", "ls: free 1024 KB"];
  assert.deepEqual(packSizes(ls), { bus: 2883584, coach: 34816 });
  assert.deepEqual(packSizes(["ls: pack.bcpk 10", "ls: free 9 KB"]), { bus: 10, coach: 0 });
  assert.deepEqual(packSizes(["ls: pack.bcpk.part 10"]), { bus: 0, coach: 0 });  // a half-written one is not a pack
});

test("the voice pack: @voice read, and whether every stop in the route pack can be said", () => {
  assert.equal(VOICE_FILE, "voice.bcvp");
  const all = parseVoice("voice: ready, 1717 clips, voice bf_emma, 10 kbit/s, made 2026-12-10 (checked in 478 ms); every name in the route pack has a clip");
  assert.deepEqual(all, { ready: true, clips: 1717, voice: "bf_emma", kbps: 10, made: "2026-12-10", missing: 0 });
  assert.equal(voiceSummary(all), "1,717 clips, 10 kbit/s, made 2026-12-10; every stop in its route pack can be said");
  const some = parseVoice("voice: ready, 1717 clips, voice bf_emma, 10 kbit/s, made 2026-12-10 (checked in 478 ms); 3 names in the route pack with no clip (make the voice pack again); speaking");
  assert.equal(some.missing, 3);
  assert.match(voiceSummary(some), /3 names in its route pack cannot be said yet: make the voice pack again$/);
  assert.equal(parseVoice("voice: ready, 9 clips, voice x, 8 kbit/s, made 2026-12-01 (checked in 3 ms); 1 name in the route pack with no clip").missing, 1);
  assert.equal(parseVoice("voice: ready, 9 clips, voice x, 8 kbit/s, made 2026-12-01 (checked in 3 ms)").missing, null);  // no route pack loaded
  assert.equal(voiceSummary(parseVoice("voice: no voice pack (send voice.bcvp)")), "None yet");
  assert.equal(voiceSummary(null), "None yet");
  assert.equal(voiceSummary(parseVoice("voice: voice pack refused: Crc")), "Not usable (voice pack refused: Crc)");
  assert.equal(parseVoice("ride: route pack ok"), null);
});

test("sizes: small packs in KB, so a 34 KB coach pack is not shown as 0.0 MB", () => {
  assert.equal(fileSize(34205), "34 KB");
  assert.equal(fileSize(300), "1 KB");
  assert.equal(fileSize(999_499), "999 KB");
  assert.equal(fileSize(2_808_800), "2.8 MB");
  assert.equal(fileSize(1_000_000), "1.0 MB");
});
