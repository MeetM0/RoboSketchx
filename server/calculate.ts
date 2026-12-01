// Exact arithmetic for the robot's answers. Small language models often get sums wrong, so the
// model writes the sum and this works it out. A tiny parser, not eval: only numbers, + - * / ^,
// brackets and a few functions, so nothing the model writes can run as code.

const FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
};
const CONSTANTS: Record<string, number> = { pi: Math.PI };
const MAX_LENGTH = 200;

/** Works out `expression`, e.g. "12 * (3 + 4)", "2^10", "sqrt(81)", "7 × 8", "20 ÷ 4". */
export function calculate(expression: string): number {
  if (expression.length > MAX_LENGTH) throw new Error('That sum is too long.');
  const src = expression
    .toLowerCase()
    .replace(/[×x]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–]/g, '-')
    .replace(/,/g, '');
  let at = 0;

  const peek = () => {
    while (src[at] === ' ') at++;
    return src[at];
  };
  const fail = (): never => {
    throw new Error(`I can't read the sum "${expression}".`);
  };

  // sum := product (('+' | '-') product)*
  function sum(): number {
    let value = product();
    for (let c = peek(); c === '+' || c === '-'; c = peek()) {
      at++;
      value = c === '+' ? value + product() : value - product();
    }
    return value;
  }
  // product := unary (('*' | '/' | '%') unary)*
  function product(): number {
    let value = unary();
    for (let c = peek(); c === '*' || c === '/' || c === '%'; c = peek()) {
      at++;
      const right = unary();
      if (c !== '*' && right === 0) throw new Error("You can't divide by zero.");
      value = c === '*' ? value * right : c === '/' ? value / right : value % right;
    }
    return value;
  }
  // unary := ('-' | '+') unary | power   (so -3^2 = -9, as in maths class)
  function unary(): number {
    const c = peek();
    if (c === '-' || c === '+') {
      at++;
      return c === '-' ? -unary() : unary();
    }
    return power();
  }
  // power := atom ('^' unary)?   (right-associative: 2^3^2 = 2^9)
  function power(): number {
    const base = atom();
    if (peek() !== '^') return base;
    at++;
    return base ** unary();
  }
  // atom := number | '(' sum ')' | name '(' sum ')' | constant
  function atom(): number {
    const c = peek();
    if (c === '(') {
      at++;
      const value = sum();
      if (peek() !== ')') fail();
      at++;
      return value;
    }
    const number = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/.exec(src.slice(at));
    if (number) {
      at += number[0].length;
      return Number(number[0]);
    }
    const name = /^[a-z]+/.exec(src.slice(at));
    if (!name) return fail();
    at += name[0].length;
    if (name[0] in CONSTANTS) return CONSTANTS[name[0]];
    const fn = FUNCTIONS[name[0]];
    if (!fn || peek() !== '(') return fail();
    at++;
    const value = fn(sum());
    if (peek() !== ')') fail();
    at++;
    return value;
  }

  const value = sum();
  if (peek() !== undefined) fail();
  if (!Number.isFinite(value)) throw new Error('That number is too big to say.');
  return value;
}

/** A result as it should be said: no float noise ("0.30000000000000004" → "0.3"). */
export function formatNumber(value: number): string {
  const rounded = Number(value.toPrecision(12));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}
