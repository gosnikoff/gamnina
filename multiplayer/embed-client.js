import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const htmlPath = resolve(root, "minus34.html");
const clientPath = resolve(import.meta.dirname, "client.js");
let html = readFileSync(htmlPath, "utf8");

function replaceOnce(source, before, after) {
  const first = source.indexOf(before);
  if (first < 0 || source.indexOf(before, first + before.length) >= 0) throw new Error(`Expected one occurrence of ${before}`);
  return `${source.slice(0, first)}${after}${source.slice(first + before.length)}`;
}

if (!html.includes('window.addEventListener("minus34-window"')) {
  html = replaceOnce(
    html,
    "const live = glassSolver = liveGlass(rubber);",
    'const live = glassSolver = liveGlass(rubber);\n      const windowOpen = { left: false, right: false };\n      window.addEventListener("minus34-window", (event) => { const side = event.detail?.side; if (side === "left" || side === "right") windowOpen[side] = Boolean(event.detail.open); });',
  );
  html = replaceOnce(html, "u.sideWet.value.set(live.left, live.right);", "u.sideWet.value.set(windowOpen.left ? -1 : live.left, windowOpen.right ? -1 : live.right);");
  html = replaceOnce(html, "bool windshield=wp.x>-.474&&wp.x<1.135;", "bool windshield=wp.x>-.474&&wp.x<1.135;\n   bool openSide=!windshield&&(dir.x<0.?sideWet.x:sideWet.y)<-.5;");
  html = replaceOnce(
    html,
    "drops=glassGrain(glass,46.,.019+.106*wet)+glassGrain(glass,137.,.056+.212*wet);",
    "drops=openSide?vec3(0.):glassGrain(glass,46.,.019+.106*wet)+glassGrain(glass,137.,.056+.212*wet);",
  );
  html = replaceOnce(
    html,
    "   }\n   vec4 slush=vec4(0.);",
    "   }\n   if(openSide){state=vec4(0.);marks=vec4(0.);slope=vec2(0.);grit=0.;}\n   vec4 slush=vec4(0.);",
  );
  html = replaceOnce(html, "if(slushOn>.5&&peek<.5){", "if(slushOn>.5&&peek<.5&&!openSide){");
}

const styleStart = html.lastIndexOf("<style>#mpPanel");
const scriptStart = html.lastIndexOf("<script>");
const scriptEnd = html.indexOf("</script>", scriptStart);
if (styleStart < 0 || scriptStart < styleStart || scriptEnd < 0) throw new Error("Multiplayer block was not found in minus34.html");
const markup = `<style>#mpPanel{position:fixed;z-index:20;left:18px;top:58px;width:min(340px,calc(100vw - 36px));box-sizing:border-box;padding:12px;background:#101317ed;color:#f4f6f8;border:1px solid #ffffff38;border-radius:8px;font:13px/1.4 system-ui;backdrop-filter:blur(10px)}#mpPanel[hidden]{display:none}#mpPanel header,.mpRow{display:flex;justify-content:space-between;gap:6px;margin-top:8px}#mpPanel button,#mpPanel input{font:inherit;color:inherit;background:#ffffff12;border:1px solid #ffffff2b;border-radius:5px;padding:7px}#mpPanel button:disabled{opacity:.5}#mpPanel input{min-width:0;width:100%;box-sizing:border-box}#mpStatus{margin:7px 0;color:#b8c0c8}#mpRole{margin-top:8px;color:#d5dce4}#mpSoundCloud{width:100%;height:120px;border:0;margin-top:8px}#mpSnow{position:fixed;z-index:6;inset:0;pointer-events:none;opacity:0;transition:opacity .2s}#mpSnow.on{opacity:.8}#mpSnow canvas{width:100%;height:100%}</style><button id="mpToggle" style="position:fixed;z-index:21;left:18px;top:18px;background:#101317dd;color:#fff;border:1px solid #ffffff38;border-radius:5px;padding:8px 10px;font:13px system-ui">Мультиплеер</button><section id="mpPanel" hidden><header><b>Мультиплеер</b><button id="mpClose" type="button">×</button></header><div id="mpRole">Не подключено</div><input id="mpEndpoint" placeholder="wss://имя-сервиса.onrender.com" aria-label="Адрес сервера"><div class="mpRow"><input id="mpRoom" maxlength="16" value="RALLY" aria-label="Код комнаты"><button id="mpJoin" type="button">Подключить</button></div><input id="mpName" maxlength="20" placeholder="Ваше имя"><div id="mpStatus">Не подключено</div><div id="mpPlayers">Ожидание игроков</div><div class="mpRow"><button id="mpLeft" type="button">Левое окно: закрыто</button><button id="mpRight" type="button">Правое окно: закрыто</button></div><input id="mpTrack" placeholder="Ссылка на публичный трек SoundCloud"><div class="mpRow"><button id="mpLoad" type="button" disabled>Загрузить трек</button><button id="mpPlay" type="button" disabled>Играть / пауза</button></div><button id="mpEnableAudio" type="button" style="width:100%;margin-top:6px">Включить звук</button><iframe id="mpSoundCloud" title="Общий плеер SoundCloud" allow="autoplay; encrypted-media" scrolling="no"></iframe><small>Звук запускается после нажатия в браузере каждого игрока.</small></section><div id="mpSnow"><canvas></canvas></div>`;
const client = readFileSync(clientPath, "utf8");
const result = `${html.slice(0, styleStart)}${markup}<script>${client}</script>${html.slice(scriptEnd + "</script>".length)}`;
writeFileSync(htmlPath, result, "utf8");