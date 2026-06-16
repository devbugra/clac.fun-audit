-- TokenV2.lotterySeedReady: schema was ahead of migrations (decoupled lottery flow).
-- IF NOT EXISTS keeps this safe if the column was already added via db push.
ALTER TABLE "TokenV2" ADD COLUMN IF NOT EXISTS "lotterySeedReady" BOOLEAN NOT NULL DEFAULT false;

-- SyncStateV2.factoryPaused: mirror ClacFactoryV2.paused() (PausedSet events) so the
-- API/frontend can read the emergency-pause state without a chain call.
ALTER TABLE "SyncStateV2" ADD COLUMN IF NOT EXISTS "factoryPaused" BOOLEAN NOT NULL DEFAULT false;
