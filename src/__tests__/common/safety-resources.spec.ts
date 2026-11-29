import {
  crisisLine,
  getSafetyResources,
} from '../../common/constants/safety-resources';

describe('getSafetyResources', () => {
  it('gives US members the US set with 911 and 988', () => {
    const us = getSafetyResources('us');
    expect(us.emergency.number).toBe('911');
    expect(JSON.stringify(us)).toContain('988');
  });

  it.each(['FR', 'ZZ'])(
    'gives %s the international set with no US numbers',
    (country) => {
      const set = getSafetyResources(country);
      expect(set.emergency.number).toBeNull();
      const text = JSON.stringify(set);
      expect(text).toContain('findahelpline.com');
      expect(text).not.toMatch(/\b(911|988|741741|EEOC)\b/);
    },
  );
});

it.each([
  ['GB', '999', '116 123'],
  ['CA', '911', '988'],
  ['IN', '112', '14416'],
  ['ZA', '112', '0800 567 567'],
  ['AU', '000', '13 11 14'],
  ['NG', '112', 'findahelpline.com'],
])('gives %s its own emergency number and lines', (code, emergency, line) => {
  const set = getSafetyResources(code);
  expect(set.emergency.number).toBe(emergency);
  expect(JSON.stringify(set)).toContain(line);
  expect(JSON.stringify(set)).not.toContain('EEOC');
});

it('keeps the US set, plus international lines, for members with no country yet', () => {
  const set = getSafetyResources(null);
  expect(set.emergency.number).toBe('911');
  const text = JSON.stringify(set);
  expect(text).toContain('988');
  expect(text).toContain('findahelpline.com');
});

describe('crisisLine', () => {
  it('names 988 only for the US', () => {
    expect(crisisLine('US')).toContain('988');
    expect(crisisLine('GB')).not.toContain('988');
    expect(crisisLine('GB')).toContain('999');
    expect(crisisLine(null)).toContain('988');
    expect(crisisLine('FR')).toContain('local emergency number');
  });
});
