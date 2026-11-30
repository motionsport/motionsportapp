import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import * as schema from './schema';
import { databaseUrl } from '../config/database-url';

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: databaseUrl() });
  readonly db = drizzle({ client: this.pool, schema });

  async onModuleDestroy() {
    await this.pool.end();
  }
}
