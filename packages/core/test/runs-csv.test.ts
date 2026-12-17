import { describe, expect, it } from 'vitest';
import { csvCell, csvLine } from '../src/runs/csv.js';

/** D#31 API-3a follow-up, criterion 15: the CSV writer the runs export uses. */
describe('runs/csv: csvCell and csvLine', () => {
  it('quotes a value containing a double quote, a comma, a newline or a carriage return, and doubles inner quotes', () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell('a\rb')).toBe('"a\rb"');
  });

  it('prefixes a value starting with =, +, -, @, a tab or a carriage return with an apostrophe', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@mention')).toBe("'@mention");
    expect(csvCell('\tx')).toBe("'\tx");
    // A leading \r also needs quoting once the apostrophe is prefixed, since \r itself still triggers NEEDS_QUOTING.
    expect(csvCell('\rx')).toBe('"\'\rx"');
  });

  it('leaves an ordinary value, and an empty value, untouched', () => {
    expect(csvCell('succeeded')).toBe('succeeded');
    expect(csvCell('')).toBe('');
  });

  it('quotes a formula-escaped value whose prefixed form also needs quoting (a leading quote containing a comma)', () => {
    expect(csvCell('=a,b')).toBe('"\'=a,b"');
  });

  it('csvLine joins cells with a comma and ends the row with \\r\\n', () => {
    expect(csvLine(['a', 'b', 'c'])).toBe('a,b,c\r\n');
    expect(csvLine(['x,y', 'plain'])).toBe('"x,y",plain\r\n');
    expect(csvLine([])).toBe('\r\n');
  });
});
