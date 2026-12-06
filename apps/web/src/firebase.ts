import type { FirebaseWebConfig } from './api.js';

/**
 * Google sign-in through Firebase Authentication. The SDK is loaded only when the user clicks
 * "Sign in", keeps tokens in memory only, and is signed out right after the ID token has been
 * exchanged for SyncPad's own HttpOnly session cookie.
 */
let cached: Promise<{
  auth: import('@firebase/auth').Auth;
  mod: typeof import('@firebase/auth');
}> | null = null;

function load(config: FirebaseWebConfig) {
  cached ??= (async () => {
    const [{ initializeApp }, mod] = await Promise.all([
      import('@firebase/app'),
      import('@firebase/auth'),
    ]);
    const app = initializeApp({
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
    });
    const auth = mod.initializeAuth(app, {
      persistence: mod.inMemoryPersistence,
      popupRedirectResolver: mod.browserPopupRedirectResolver,
    });
    return { auth, mod };
  })();
  return cached;
}

/** Opens the Google popup and returns a fresh Firebase ID token. */
export async function googleIdToken(config: FirebaseWebConfig): Promise<string> {
  const { auth, mod } = await load(config);
  const provider = new mod.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await mod.signInWithPopup(auth, provider);
  try {
    return await mod.getIdToken(cred.user);
  } finally {
    await mod.signOut(auth);
  }
}

/** Setup problems that the Firebase console fixes, keyed by Firebase Auth error code. */
const HINTS: Record<string, string> = {
  'auth/configuration-not-found':
    'Firebase Authentication is not set up for this project. In the Firebase console open ' +
    'Authentication, click "Get started", and enable the Google sign-in method.',
  'auth/operation-not-allowed':
    'Google sign-in is not enabled. In the Firebase console open Authentication → ' +
    'Sign-in method and enable Google.',
  'auth/unauthorized-domain':
    'This domain is not authorized. In the Firebase console add it under Authentication → ' +
    'Settings → Authorized domains.',
  'auth/invalid-api-key': 'The Firebase API key is invalid. Check FIREBASE_API_KEY in .env.',
  'auth/popup-blocked': 'The sign-in popup was blocked. Allow popups for this site and try again.',
  'auth/network-request-failed': 'Could not reach Firebase. Check your connection and try again.',
};

/**
 * A readable message for a failed sign-in (null when the user just closed the popup). Unknown
 * errors include their Firebase code so the cause is visible; codes contain no secrets.
 */
export function signInErrorMessage(err: unknown): string | null {
  const code = (err as { code?: unknown }).code;
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return null;
  if (typeof code === 'string') {
    return HINTS[code] ?? `Sign-in failed (${code}). Please try again.`;
  }
  return 'Sign-in failed. Please try again.';
}
