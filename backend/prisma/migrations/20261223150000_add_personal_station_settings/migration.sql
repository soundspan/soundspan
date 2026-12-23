-- CreateEnum
CREATE TYPE "StationSources" AS ENUM ('LIBRARY', 'ALL');

-- CreateTable
CREATE TABLE "PersonalStationSettings" (
    "userId" TEXT NOT NULL,
    "familiarity" INTEGER NOT NULL DEFAULT 50,
    "energy" INTEGER,
    "sources" "StationSources" NOT NULL DEFAULT 'LIBRARY',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PersonalStationSettings_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "PersonalStationSettings" ADD CONSTRAINT "PersonalStationSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
