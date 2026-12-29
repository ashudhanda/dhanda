// Screenshot requirements ko ek turn ke andar surakshit rakho.
//
// Pehle remember_visual ek hi summary rakhta tha: doosri call pehli ko
// overwrite kar deti thi aur 1,200 characters se lambi list chupchaap
// kat jati thi — 10 task wale screenshot ke aakhri task gayab ho sakte
// the. Ab har part judta hai, koi part doosre ko nahi mitata, aur
// truncation ho to model ko saaf bataya jata hai taaki wo chhota karke
// dobara bheje, chupchaap requirement na khoye.

export const MAX_VISUAL_PART_CHARS = 3_500;
export const MAX_VISUAL_TOTAL_CHARS = 14_000;
export const MAX_VISUAL_PARTS = 8;

// turn par part jodo. Returns { ok, message } — message tool result
// bankar model ko wapas jata hai, isliye checklist har round me
// context me rehti hai.
export function addVisualPart(turn, summary) {
  const text = String(summary || '').trim();
  if (!text) return { ok: false, message: 'Error: remember_visual summary khaali hai.' };
  if (!Array.isArray(turn.visualParts)) turn.visualParts = [];
  if (turn.visualParts.length >= MAX_VISUAL_PARTS) {
    return {
      ok: false,
      message: `Error: checklist ke ${MAX_VISUAL_PARTS} part ho gaye hain. Naye part ki jagah purane parts ko hi follow karo.`,
    };
  }
  const used = turn.visualParts.reduce((n, p) => n + p.length, 0);
  if (text.length > MAX_VISUAL_PART_CHARS || used + text.length > MAX_VISUAL_TOTAL_CHARS) {
    return {
      ok: false,
      message: `Error: ye part bahut lamba hai (${text.length} characters). ` +
        `Har part ${MAX_VISUAL_PART_CHARS} characters se chhota rakho aur task list ko ` +
        'numbered parts me baant kar dobara bhejo. Kuch bhi save nahi hua hai.',
    };
  }
  turn.visualParts.push(text);
  const checklist = turn.visualParts
    .map((part, i) => (turn.visualParts.length > 1 ? `--- Checklist part ${i + 1} ---\n${part}` : part))
    .join('\n');
  return {
    ok: true,
    message: `Screenshot requirements save ho gayi (${turn.visualParts.length} part). ` +
      'Image ab context se hat jayegi, is checklist ko poore turn me follow karo:\n' + checklist,
  };
}

// Turn khatam hone par project memory ke liye ek summary.
export function visualSummary(turn) {
  if (!Array.isArray(turn?.visualParts) || !turn.visualParts.length) return '';
  return turn.visualParts.join('\n');
}
