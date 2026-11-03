CREATE TABLE reconciliations(
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id BETWEEN 1 AND 999999),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    day TEXT NOT NULL CHECK(length(day)=10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND day>='0001-01-01' AND date(day,'+0 days') IS day),
    statement_balance_cents INTEGER NOT NULL CHECK(typeof(statement_balance_cents)='integer' AND statement_balance_cents BETWEEN -999999999 AND 999999999),
    book_balance_cents INTEGER NOT NULL CHECK(typeof(book_balance_cents)='integer' AND book_balance_cents BETWEEN -99999999999999999 AND 99999999999999999),
    delta_cents INTEGER NOT NULL CHECK(typeof(delta_cents)='integer' AND delta_cents=statement_balance_cents-book_balance_cents),
    applied INTEGER NOT NULL CHECK(applied IN (0,1)),
    note TEXT NOT NULL CHECK(length(trim(note))>0 AND length(CAST(note AS BLOB))<=60),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    voided INTEGER NOT NULL DEFAULT 0 CHECK(voided IN (0,1)),
    voided_at INTEGER,
    CHECK(applied=0 OR (delta_cents<>0 AND delta_cents BETWEEN -999999999 AND 999999999)),
    CHECK((voided=0 AND voided_at IS NULL) OR (voided=1 AND typeof(voided_at)='integer'))
);
CREATE INDEX reconciliations_account_day ON reconciliations(account_id,day);
CREATE INDEX reconciliations_account_history ON reconciliations(account_id,id DESC);
CREATE TRIGGER reconciliation_snapshot_immutable BEFORE UPDATE ON reconciliations
WHEN NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id
    OR NEW.day IS NOT OLD.day OR NEW.statement_balance_cents IS NOT OLD.statement_balance_cents
    OR NEW.book_balance_cents IS NOT OLD.book_balance_cents OR NEW.delta_cents IS NOT OLD.delta_cents
    OR NEW.applied IS NOT OLD.applied OR NEW.note IS NOT OLD.note
    OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
    OR NEW.voided<OLD.voided OR (OLD.voided=1 AND NEW.voided_at IS NOT OLD.voided_at)
BEGIN SELECT RAISE(ABORT,'Reconciliation snapshots are immutable'); END;
CREATE TRIGGER reconciliation_delete_forbidden BEFORE DELETE ON reconciliations
BEGIN SELECT RAISE(ABORT,'Reconciliations retain their audit history'); END;
