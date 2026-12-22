export function postgresSql(sql: string): string {
  let translated = sql.trim().replace(/;+\s*$/, '');
  const ignoreInsert = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(translated);
  if (ignoreInsert) {
    translated = translated.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(translated)) {
      translated += ' ON CONFLICT DO NOTHING';
    }
  }

  let parameterIndex = 0;
  let quote: "'" | '"' | null = null;
  let output = '';
  for (let index = 0; index < translated.length; index += 1) {
    const char = translated[index];
    if (quote) {
      output += char;
      if (char === quote) {
        if (translated[index + 1] === quote) {
          output += translated[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      } else if (char === '\\' && quote === "'" && index + 1 < translated.length) {
        output += translated[index + 1];
        index += 1;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
    } else if (char === '?') {
      parameterIndex += 1;
      output += `$${parameterIndex}`;
    } else {
      output += char;
    }
  }
  return output;
}
