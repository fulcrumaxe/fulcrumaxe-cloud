import { memorySyncHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = memorySyncHandler;
export const POST = memorySyncHandler;
