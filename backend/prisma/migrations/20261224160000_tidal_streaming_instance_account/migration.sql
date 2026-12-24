-- Admin toggle: every user streams TIDAL through the admin account.
ALTER TABLE "SystemSettings" ADD COLUMN "tidalStreamingUseInstanceAccount" BOOLEAN NOT NULL DEFAULT false;
