// The wake word, checked on what the robot heard. The robot can't recognise "RoboSketch" on
// the chip yet, so it sends what it hears and the server ignores anything not addressed to it.
// Speech-to-text spells the name many ways ("Robo sketch", "robot sketch", "Roboscetch"), so
// the first words are compared loosely.

const GREETINGS = new Set(['hey', 'hi', 'hello', 'ok', 'okay', 'oh', 'yo', 'dear']);

const normalise = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Edit distance between two short strings. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * What was said after the wake word, or null if the speech doesn't start with it. "Hey
 * RoboSketch, draw a cat" → "draw a cat"; "RoboSketch!" → "".
 */
export function afterWakeWord(text: string, wakeWord: string): string | null {
  const target = normalise(wakeWord);
  if (!target) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  let start = 0;
  while (start < words.length - 1 && GREETINGS.has(normalise(words[start]))) start++;
  // Long names forgive two slips, short ones one.
  const allowed = target.length >= 8 ? 2 : 1;
  for (let n = 1; n <= 3 && start + n <= words.length; n++) {
    const heard = words
      .slice(start, start + n)
      .map(normalise)
      .join('');
    if (distance(heard, target) <= allowed) {
      return words
        .slice(start + n)
        .join(' ')
        .replace(/^[\s,.!?;:-]+/, '');
    }
  }
  return null;
}
