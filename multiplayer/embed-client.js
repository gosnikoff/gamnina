import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const directory = fileURLToPath(new URL(".", import.meta.url));
const htmlPath = resolve(directory, "..", "minus34.html");
const startMarker = "<!-- minus34 multiplayer:start -->";
const endMarker = "<!-- minus34 multiplayer:end -->";
const multiplayerRoot = "minus34-multiplayer-root";
const original = readFileSync(htmlPath, "utf8");
const checkOnly = process.argv.includes("--check");

function removeEmbeddedBlock(source) {
  const markedStart = source.indexOf(startMarker);
  const markedEnd = source.indexOf(endMarker);
  if (markedStart >= 0 || markedEnd >= 0) {
    if (markedStart < 0 || markedEnd <= markedStart || source.indexOf(startMarker, markedStart + 1) >= 0 || source.indexOf(endMarker, markedEnd + 1) >= 0) {
      throw new Error("Expected one complete multiplayer block");
    }
    return source.slice(0, markedStart) + source.slice(markedEnd + endMarker.length);
  }

  // Recover files produced by the previous embed script. It inserted the
  // multiplayer block into the last game script, so remove the block and join
  // the two parts of the game script back together before rebuilding it.
  const legacyStart = source.indexOf("<style>#mpPanel{");
  if (legacyStart < 0) return source;
  const legacyScript = source.indexOf("<script>(() => {", legacyStart);
  if (legacyScript < 0) throw new Error("Legacy multiplayer markup is incomplete");
  const legacyEnd = source.indexOf("</script>", legacyScript);
  if (legacyEnd < 0) throw new Error("Legacy multiplayer script is incomplete");
  return source.slice(0, legacyStart) + source.slice(legacyEnd + "</script>".length);
}

function validateScripts(source, embeddedClient) {
  const scripts = [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (scripts.length < 2 || scripts.at(-1)[1].trim() !== embeddedClient.trim()) throw new Error("Expected multiplayer to be the final standalone inline script");
  for (const [index, match] of scripts.entries()) {
    const line = source.slice(0, match.index).split("\n").length;
    new Script(match[1], { filename: `minus34.html:inline-${index + 1}`, lineOffset: line - 1 });
  }
}

const html = removeEmbeddedBlock(original);
const bodyEnd = /<\/body>\s*<\/html>\s*$/i.exec(html);
if (!bodyEnd || !/<\/script>\s*$/i.test(html.slice(0, bodyEnd.index))) throw new Error("Expected the game script to close before </body>");
const markup = readFileSync(resolve(directory, "panel.html"), "utf8").trimEnd();
const client = readFileSync(resolve(directory, "client.js"), "utf8").trimEnd();
if (!markup.startsWith(`<div id="${multiplayerRoot}">`) || /<script\b|<\/body>/i.test(markup) || /<\/script\b/i.test(client)) throw new Error("Invalid multiplayer sources for the inline block");
const embedded = `${startMarker}\n${markup}\n<script>\n${client}\n</script>\n${endMarker}`;
const result = `${html.slice(0, bodyEnd.index).trimEnd()}\n${embedded}\n${html.slice(bodyEnd.index)}`;
validateScripts(result, client);
if (original === result) console.log("Embedded multiplayer is up to date");
else if (checkOnly) throw new Error("The embedded multiplayer is out of date; run npm run embed");
else {
  writeFileSync(htmlPath, result, "utf8");
  console.log(`Embedded multiplayer client into ${htmlPath}`);
}
