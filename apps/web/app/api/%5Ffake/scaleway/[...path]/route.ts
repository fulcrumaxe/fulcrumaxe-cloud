import { fakeScalewayHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (req: Request): Promise<Response> => fakeScalewayHandler(req);
export const POST = GET;
export const PUT = GET;
export const DELETE = GET;
