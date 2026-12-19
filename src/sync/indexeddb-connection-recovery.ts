import { unwrap, type DBSchema, type IDBPDatabase } from "idb";
import { isIndexedDbConnectionLostMessage } from "../i18n/error-presentation";

interface RawDatabaseWithTransaction {
  transaction: (...args: unknown[]) => IDBTransaction;
}

function isConnectionLostError(error: unknown): boolean {
  if (typeof error === "string") return isIndexedDbConnectionLostMessage(error);
  if (error === null || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string"
    && isIndexedDbConnectionLostMessage(message);
}

/**
 * Forget one cached IndexedDB connection when the host reports that it lost
 * the database connection.
 *
 * `idb` reports an abnormal close through its `terminated` callback, which
 * depends on the `close` event. WebKit can discard the connection after a
 * background suspension without delivering that event. Watch transaction
 * creation and transaction failure events for the known connection-lost
 * error and clear the owner's cached promise through `onConnectionLost`.
 *
 * This only drops a dead handle. It never retries a read or write itself;
 * the original error still reaches its caller, and the next access opens a
 * fresh connection. Any retry remains the caller's explicit, bounded decision.
 */
export function watchIndexedDbConnectionLoss<DBTypes extends DBSchema>(
  database: IDBPDatabase<DBTypes>,
  onConnectionLost: () => void,
): IDBPDatabase<DBTypes> {
  const raw = unwrap(database) as unknown as RawDatabaseWithTransaction;
  const originalTransaction = raw.transaction.bind(raw);
  const forgetIfLost = (error: unknown): void => {
    if (isConnectionLostError(error)) onConnectionLost();
  };

  raw.transaction = function (...args: unknown[]): IDBTransaction {
    let transaction: IDBTransaction;
    try {
      transaction = originalTransaction(...args);
    } catch (error) {
      forgetIfLost(error);
      throw error;
    }
    transaction.addEventListener("abort", () => {
      forgetIfLost(transaction.error);
    });
    transaction.addEventListener("error", (event) => {
      forgetIfLost((event.target as IDBRequest | null)?.error);
    });
    return transaction;
  };
  return database;
}
