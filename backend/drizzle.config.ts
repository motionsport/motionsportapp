import { defineConfig } from 'drizzle-kit';
import { databaseUrl } from './src/config/database-url';

export default defineConfig({
  schema: './src/database/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: databaseUrl()!,
  },
});
