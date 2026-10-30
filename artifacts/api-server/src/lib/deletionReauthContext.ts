import { getAuth } from "@clerk/express";

/** Trusted Clerk session facts shared by deletion options and mutations. */
export function reauthContext(req: Parameters<typeof getAuth>[0]) {
  try {
    const auth = getAuth(req) as {
      factorVerificationAge?: [number, number] | null;
      sessionId?: string | null;
    };
    return {
      factorVerificationAge: auth.factorVerificationAge ?? null,
      sessionId: auth.sessionId ?? null,
    };
  } catch {
    // Missing session facts are not proof of a recent sign-in.
    return { factorVerificationAge: null, sessionId: null };
  }
}
