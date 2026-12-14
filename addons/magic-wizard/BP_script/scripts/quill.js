// The Word Quill. Tap inside a circle to copy its words, then tap on open
// ground to write them again. The words come from the same language as
// /scriptevent magic:say, so a copied circle can be read and changed in chat.
import { safe } from "./state.js";
import { circleUnder, makeFromCode } from "./circles.js";
import { wordsOf } from "./words.js";

// One small page of words for each player: the words, the name of the circle.
const PAGES = new Map();

export function remember(player, message) {
  const text = (message ?? "").trim();
  if (!text) return;
  PAGES.set(player.id, text);
}

export function pageOf(player) {
  return PAGES.get(player.id);
}

function copy(player, circle) {
  const text = `${circle.shape} ${wordsOf(circle)}`;
  PAGES.set(player.id, text);
  player.sendMessage(`§dCopied§7: §f${text}`);
  player.sendMessage("§7Tap the quill on open ground to write it there.");
  safe("quill sound", () =>
    player.dimension.playSound(
      "note.pling",
      { x: player.location.x, y: player.location.y + 1, z: player.location.z },
      { pitch: 1.6, volume: 0.5 },
    ),
  );
}

// Tap with the quill: copy the circle you stand in, or write the page you hold.
export function useQuill(player) {
  const circle = circleUnder(player);
  if (circle) {
    copy(player, circle);
    return;
  }
  const text = PAGES.get(player.id);
  if (!text) {
    player.sendMessage("§7The quill is empty. Stand in a circle and tap it to copy the words.");
    return;
  }
  makeFromCode(player, text);
  safe("quill write", () =>
    player.dimension.spawnParticle("magic:orbit_violet", {
      x: player.location.x,
      y: player.location.y + 1,
      z: player.location.z,
    }),
  );
}

export function quillHelp(player) {
  const text = PAGES.get(player.id);
  player.sendMessage("§dWord Quill§7: copy a circle, then write it somewhere else.");
  player.sendMessage("§7Tap the quill inside a circle to copy its words.");
  player.sendMessage("§7Tap the quill on open ground to write those words again.");
  player.sendMessage("§7The words also come from §f/scriptevent magic:say§7, and from §fmagic:code");
  player.sendMessage(text ? `§7On your page: §f${text}` : "§7Your page is empty.");
}

export function clearPage(player) {
  PAGES.delete(player.id);
  player.sendMessage("§7The quill is empty.");
}

// A line for the action bar while the quill is in hand.
export function quillBar(player) {
  const text = PAGES.get(player.id);
  const circle = circleUnder(player);
  if (circle) return "§dWord Quill§8  tap to copy §f" + wordsOf(circle);
  if (text) return "§dWord Quill§8  tap to write §f" + text;
  return "§dWord Quill§8  empty. Tap inside a circle to copy.";
}
