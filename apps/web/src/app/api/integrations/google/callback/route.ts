import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServerClient, encrypt, upsertIntegration } from "@agents/db";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const errorParam = searchParams.get("error");

  if (errorParam) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=${errorParam}`,
    );
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.redirect(`${origin}/login`);
  }

  const cookieState = request.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith("google_oauth_state="))
    ?.split("=")[1];

  if (!state || !cookieState || state !== cookieState) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=state_mismatch`,
    );
  }

  if (!code) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=no_code`,
    );
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=not_configured`,
    );
  }

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: `${origin}/api/integrations/google/callback`,
    }).toString(),
  });

  const tokenData = (await tokenRes.json().catch(() => ({}))) as GoogleTokenResponse;

  if (!tokenRes.ok || !tokenData.access_token || !tokenData.refresh_token) {
    console.error("Google token exchange failed:", {
      status: tokenRes.status,
      error: tokenData.error,
    });
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=token_exchange`,
    );
  }

  const expiresAt = new Date(
    Date.now() + (tokenData.expires_in ?? 3600) * 1000,
  ).toISOString();
  const encryptedTokens = encrypt(
    JSON.stringify({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      expires_at: expiresAt,
    }),
  );

  const scopes = tokenData.scope ? tokenData.scope.split(" ") : [];

  const db = createServerClient();
  await upsertIntegration(db, user.id, "google", scopes, encryptedTokens);

  const response = NextResponse.redirect(`${origin}/settings?google=connected`);
  response.cookies.delete("google_oauth_state");
  return response;
}
