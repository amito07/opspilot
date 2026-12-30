-- now() is the start of the transaction. A change that waited for a lock showed an earlier time than the entry before
-- it, so an entry takes the time at which it is written.
alter table audit_events alter column created_at set default clock_timestamp();
