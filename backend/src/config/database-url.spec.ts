import { databaseUrl } from './database-url';

describe('databaseUrl', () => {
  it('PD_DATABASE_URL wins; without it DATABASE_URL', () => {
    expect(databaseUrl({ DATABASE_URL: 'postgresql://old', PD_DATABASE_URL: 'postgresql://pd' })).toBe(
      'postgresql://pd',
    );
    expect(databaseUrl({ DATABASE_URL: 'postgresql://old' })).toBe('postgresql://old');
    expect(databaseUrl({ DATABASE_URL: 'postgresql://old', PD_DATABASE_URL: '' })).toBe('postgresql://old');
    expect(databaseUrl({})).toBeUndefined();
  });
});
