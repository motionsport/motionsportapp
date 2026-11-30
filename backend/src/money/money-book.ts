import { moneyEvents } from '../database/schema';
import type { DatabaseService } from '../database/database.service';

type Db = DatabaseService['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type MoneyEvent = typeof moneyEvents.$inferInsert;

// «Книга грошей»: one row per movement of money (schema.ts moneyEvents says who pays whom by kind). Always inside the
// transaction of the action itself, so the book and the money state never disagree
export async function recordMoney(tx: Tx, event: MoneyEvent) {
  await tx.insert(moneyEvents).values(event);
}
