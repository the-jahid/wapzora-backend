import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

// Voice agents were removed from the product on 2026-12-14; their tables and the
// data in them stay in the database. Listed as external, they are ignored by
// `prisma migrate dev`, which would otherwise write a migration that drops them
// (and the server applies migrations by itself at boot, src/migrate.ts).
const removedVoiceTables = [
  'voice_phone_numbers',
  'voice_tools',
  'voice_knowledge_bases',
  'voice_knowledge_base_sources',
  'agents',
  'agent_tools',
  'broadcasts',
  'broadcast_contacts',
  'calls',
  'voice_usage',
  'call_messages',
  'activity_logs',
  'qr_scan_attempts',
].map((table) => `public.${table}`);

// The CLI (migrate, db pull, studio) and the running app use the same
// connection string: DATABASE_URL.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  experimental: { externalTables: true },
  tables: { external: removedVoiceTables },
  datasource: {
    url: env('DATABASE_URL'),
  },
});
