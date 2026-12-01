import { NextResponse, type NextRequest } from "next/server";
import { hasBasicAuth, hasCronSecret, hasIngestToken, hasIngestTokenInUrl } from "./lib/auth";

/**
 * Password-protects the dashboard. Machine endpoints (/api/ingest, /api/mcp, /api/sync)
 * may instead use their bearer tokens, which the route handlers check themselves.
 */
export function middleware(req: NextRequest) {
  if (hasBasicAuth(req.headers)) return NextResponse.next();

  const path = req.nextUrl.pathname;
  // OAuth discovery probes (/.well-known/…) must 404, not 401, so Claude treats the
  // connector as token-in-URL instead of trying to register an OAuth client.
  if (path.startsWith("/.well-known/")) return new NextResponse("Not found", { status: 404 });
  const machinePath =
    path.startsWith("/api/ingest") || path.startsWith("/api/mcp") || path.startsWith("/api/sync");
  if (machinePath && (hasIngestToken(req.headers) || hasCronSecret(req.headers))) {
    return NextResponse.next();
  }
  if (path.startsWith("/api/mcp") && hasIngestTokenInUrl(req.url)) return NextResponse.next();

  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Inventory Dashboard", charset="UTF-8"' },
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
