-- While these wait for a lock, every batch waits behind them and holds a connection of the API, and a request gives up
-- when it gets no connection for 1.5 seconds. Each waits for up to four tables, one after another, so all four together
-- must take less than that. What cannot be done now is tried again a minute later.
alter function app.create_telemetry_days() set lock_timeout = '300ms';
alter function app.drop_expired_telemetry() set lock_timeout = '300ms';
