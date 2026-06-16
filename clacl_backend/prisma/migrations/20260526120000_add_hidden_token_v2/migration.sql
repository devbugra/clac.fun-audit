-- CreateTable
CREATE TABLE "HiddenTokenV2" (
    "address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HiddenTokenV2_pkey" PRIMARY KEY ("address")
);
