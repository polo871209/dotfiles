import { decodeKittyPrintable, isKeyRelease, parseKey } from "@earendil-works/pi-tui";

const LEGACY = new Map([
  ["enter", "\r"],
  ["tab", "\t"],
  ["shift+tab", "\x1b[Z"],
  ["space", " "],
  ["backspace", "\x7f"],
  ["delete", "\x1b[3~"],
  ["up", "\x1b[A"],
  ["down", "\x1b[B"],
  ["right", "\x1b[C"],
  ["left", "\x1b[D"],
  ["home", "\x1b[H"],
  ["end", "\x1b[F"],
  ["pageUp", "\x1b[5~"],
  ["pageDown", "\x1b[6~"],
]);

const CSI = "\x1b[";
const PASTE_START = `${CSI}200~`;
const PASTE_END = `${CSI}201~`;
const KITTY_PARAMS = /^[\d;:]*u$|^[\d;]*:[\d;:]*[A-Z~]$/;

const isKitty = (data: string) => data.startsWith(CSI) && KITTY_PARAMS.test(data.slice(CSI.length));

export const terminalBytes = (data: string): string | undefined => {
  if (isKeyRelease(data)) return undefined;

  if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END))
    return data.slice(PASTE_START.length, -PASTE_END.length);

  if (!isKitty(data)) return data;
  const printable = decodeKittyPrintable(data);

  if (printable) return printable;
  const key = parseKey(data);

  if (!key) return undefined;

  const legacy = LEGACY.get(key);

  if (legacy) return legacy;
  const ctrl = /^ctrl\+([a-z])$/.exec(key);

  if (ctrl) return String.fromCharCode(ctrl[1].charCodeAt(0) - 96);
  const alt = /^alt\+(.+)$/.exec(key);
  const altKey = alt && (alt[1].length === 1 ? alt[1] : LEGACY.get(alt[1]));

  return altKey ? `\x1b${altKey}` : undefined;
};
