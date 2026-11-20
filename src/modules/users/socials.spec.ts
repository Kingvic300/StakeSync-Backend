import { describe, expect, it } from 'vitest';
import { socialHandle } from './socials.js';

describe('socialHandle', () => {
  it('accepts bare handles, @handles and profile links', () => {
    expect(socialHandle('x', '@kingvic_')).toBe('kingvic_');
    expect(socialHandle('x', 'https://twitter.com/kingvic?s=21')).toBe('kingvic');
    expect(socialHandle('x', 'x.com/kingvic')).toBe('kingvic');
    expect(socialHandle('linkedin', 'https://www.linkedin.com/in/ada-lovelace-123/')).toBe('ada-lovelace-123');
    expect(socialHandle('linkedin', 'ng.linkedin.com/in/ada')).toBe('ada');
    expect(socialHandle('instagram', 'https://instagram.com/ada.codes/')).toBe('ada.codes');
    expect(socialHandle('instagram', 'ada.codes')).toBe('ada.codes');
  });

  it('clears on empty input', () => {
    expect(socialHandle('x', '   ')).toBeNull();
  });

  it('refuses things that are not handles', () => {
    expect(() => socialHandle('x', 'this handle is way too long')).toThrow();
    expect(() => socialHandle('linkedin', 'https://linkedin.com/company/acme')).toThrow();
    expect(() => socialHandle('instagram', 'no spaces allowed')).toThrow();
  });
});
