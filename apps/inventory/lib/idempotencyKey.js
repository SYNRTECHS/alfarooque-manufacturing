/* A key for one form submission (the Idempotency-Key header of a document POST). The server returns the first document
   again when the same key arrives twice (supabase/inv-schema-v13-stock-transactions.sql). Same scheme as
   apps/accounting/lib/documentActions.js newIdempotencyKey(). */
export function newIdempotencyKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `k-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
